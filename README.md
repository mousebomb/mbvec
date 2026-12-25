# mbvec

<img src="./icon.svg" align="right" width="96" alt="mbvec 图标">

项目内本地语义检索 CLI：在本机 Ollama 嵌入模型和 `sqlite-vec` 之上，为任意 Markdown / 代码仓库建立**项目本地**的向量索引，然后用自然语言检索。

- **本地优先**：向量和索引只保存在项目根的 `.vec/` 目录，不上传代码，不做全局索引。
- **轻量**：运行时只依赖 `sqlite-vec` 和 `ignore`；数据库直接用 Node.js 内置的 `node:sqlite`，不引入 ORM、向量数据库服务或框架。
- **零构建**：Node.js v24 原生支持直接运行 `.ts`（type stripping），`node src/cli.ts ...` 即可使用。
- **可增量**：按 `mtime + size` 跳过未变文件，变化的文件重新分块后只嵌入内容哈希变化的新块。
- **不做的事**：不做 BM25 / 混合检索，不做文件监听（watch），不做全局索引，不自动下载模型。

## 环境要求

- Node.js **>= 24**（本项目在 v24.20.0 上开发与验证；不使用 Bun）
- 本机运行的 Ollama，默认地址 `http://127.0.0.1:11434`
- 默认嵌入模型 `qwen3-embedding:0.6b`（1024 维），可提前拉取：

```bash
ollama pull qwen3-embedding:0.6b
```

## 安装

```bash
cd /path/to/mbvec
npm install
```

依赖只有：

- 运行时：`sqlite-vec`、`ignore`
- 开发：`typescript`、`@types/node`

如果 npm 安装遇到网络问题，请按本机代理软件配置设置 `https_proxy` / `http_proxy` 后重试。

安装后可以直接运行入口（无需构建）：

```bash
node /path/to/mbvec/src/cli.ts --help
```

### 一键安装（全局命令 + agent 技能）

在 mbvec 仓库目录执行：

```bash
npm run setup
```

它等价于两步：

1. `npm link`：把 `mbvec` 命令注册到全局（指向本仓库 `src/cli.ts`）。
2. `mbvec install-skill`：把仓库自带技能 `skills/mbvec/SKILL.md` 安装到本机已存在的 agent 全局技能目录（自动检测 `~/.config/opencode/skills`、`~/.claude/skills`、`~/.codex/skills`、`~/.agents/skills`），让 OpenCode / Claude Code / Codex 等 agent 能自动识别并调用 `mbvec`。

常用变体：

```bash
npm run setup -- --agent opencode                 # 只装到 OpenCode
npm run setup -- --agent opencode --agent claude  # 装到指定多个 agent（目录不存在会自动创建）
npm run setup -- --dir /path/to/skills            # 装到自定义技能根目录（技能放到 <目录>/mbvec/）
npm run setup -- --skip-link --agent opencode     # 只装技能，不执行 npm link
```

也可以分步执行：先 `npm link`，再在任意目录运行 `mbvec install-skill [--agent opencode|claude|codex|agents|all|auto] [--dir 目录] [--json]`。重复安装是幂等的：技能内容一致时不改写，内置技能更新后会覆盖为最新版并显示“已更新”。

只想临时跑而不用全局命令时，直接 `node /path/to/mbvec/src/cli.ts ...` 即可；下文的示例统一写成 `mbvec`。

## 快速开始

在要检索的项目根目录执行：

```bash
cd /path/to/your-project

mbvec init                         # 创建 .vec/ 与默认配置，并确保 .gitignore 忽略 .vec/
mbvec index                        # 增量扫描并建立索引（首次会调用 Ollama 嵌入）
mbvec search "怎么把服务发布到生产环境" --top 5
mbvec search "数据库备份策略" --json
mbvec status                       # 查看项目根、索引大小、文件数、块数、模型与配置
```

以后修改了文档或代码，重新执行 `mbvec index` 即可，未变化的文件会被跳过。

## 设计图示与工作原理概览

完整图文档见 [docs/README.md](docs/README.md)：5 张独立 SVG 图（浏览器直接打开即可，可缩放、无外部依赖）覆盖模块分工、索引流程、查询流程、初始化/状态检查与多单元时序。下面给出概览与配图。

**一条主链：**

```text
项目文件（.gitignore 过滤）
        │  discovery.ts：扫描 / 安全校验
        ▼
    chunker.ts：确定性分块 → 每块 content_hash
        │
        ├─ 已有相同 content_hash 的向量？── 是 ─→ 直接复用
        │
        └─ 否 ─→ 本地 Ollama /api/embed ─→ 新向量
        ▼
    indexer.ts：按文件事务写入 SQLite（files / chunks / chunk_vectors）
        │
        ▼
    search.ts：查询嵌入 → 余弦 KNN → 回表 chunks → 片段 / JSON
```

**先记住 5 个约束：**

1. **本地项目索引**：配置在 `.vec/config.json`，索引在 `.vec/index.db`；不做全局索引，不引入外部服务（Ollama 也可以在本机）。
2. **增量索引**：`mtime + size` 未变直接跳过；变化的文件重新分块，但只嵌入 `content_hash` 缺失的新块。
3. **逐文件事务**：嵌入全部成功后才写该文件的 `files/chunks/向量`；失败不更新旧状态；致命错误立即中止并保留已完成文件。
4. **安全发现**：`.gitignore` 读取失败 fail-closed；显式路径做 `realpath` / 符号链接校验；扫描错误（`EACCES`、`EIO` 等）会保护对应范围不清理，并让本轮失败。
5. **全局指纹只认完整全量**：只有全项目范围且本轮完整成功才更新 `config_fingerprint`；首次失败或空库可以安全修正模型/维度后重试。

### 图 1：设计架构图

[打开原图 SVG](docs/01-architecture.svg) · 有哪些模块、源码文件怎么分工、数据存哪里、依赖谁？

![mbvec 设计架构图](docs/01-architecture.svg)

### 图 2：index 增量索引流程图

[打开原图 SVG](docs/02-index-flow.svg) · 一次 `mbvec index` 如何扫描、判断变更、分块、复用/嵌入、入库、清理、确认指纹？

![index 增量索引流程图](docs/02-index-flow.svg)

### 图 3：search 查询流程图

[打开原图 SVG](docs/03-search-flow.svg) · 查询如何变成向量、如何做余弦 KNN、如何回表并生成片段与错误分支？

![search 查询流程图](docs/03-search-flow.svg)

### 图 4：init / status 流程图（附 install-skill）

[打开原图 SVG](docs/04-init-status-flow.svg) · `init` 初始化了什么？`status` 检查了什么？`install-skill` 怎么工作？

![init / status / install-skill 流程图](docs/04-init-status-flow.svg)

### 图 5：index 多单元泳道时序图

[打开原图 SVG](docs/05-index-swimlane.svg) · CLI 进程、文件系统、SQLite、Ollama 在 index 中谁先谁后、请求/返回什么？

![index 多单元泳道时序图](docs/05-index-swimlane.svg)

**推荐阅读顺序：** 图 1 → 图 2 → 图 5 → 图 3 → 图 4。源码与图示对应表、关键概念小抄和最容易误解的 4 个点见 [docs/README.md](docs/README.md)。

## 命令说明

### `mbvec init`

- 在当前目录或最近的父级目录中查找已有的 `.vec/`：找到就复用该工作区根（适用于在 monorepo 子目录中运行），否则以当前目录作为项目根。
- 创建 `.vec/` 和 `.vec/config.json`（完整的默认配置，见下方配置项）。
- 确保项目根的 `.gitignore` 含 `.vec/`：
  - 没有 `.gitignore`：创建并写入 `.vec/`；
  - 已有但不含：先补换行（若末尾缺少）再追加 `.vec/`；
  - 已有：不改动，不重复追加。
- 重复执行幂等；**已存在的 `config.json` 不会被覆盖**。
- `init` 只初始化目录与配置，不创建数据库文件；首次 `index` 时才建库。

### `mbvec index [路径...]`

- 不带路径：扫描整个工作区；带路径：只处理给定的子目录或文件（相对当前目录解析，必须在项目根内）。
- 遵守 `.gitignore`（支持根目录与嵌套 `.gitignore` 的层叠和 `!` 否定规则，依赖 `ignore` 包），同时硬跳过常见生成/依赖目录：
  `.vec`、`.git`、`node_modules`、`dist`、`build`、`out`、`coverage`、`.next`、`.nuxt`、`.output`、`.svelte-kit`、`.angular`、`.cache`、`.turbo`、`.parcel-cache`、`.venv`、`venv`、`__pycache__`、`.pytest_cache`、`.mypy_cache`、`.ruff_cache`、`.tox`、`.idea`、`.vs`、`.gradle`、`target`、`vendor`、`bower_components`。
- `.gitignore` 采用 fail-closed：`ENOENT`（确实不存在）才视为没有规则；文件存在但不可读、不是普通文件、符号链接失效或解析失败时，发现阶段直接输出中文错误并中止，不会继续扫描、写入或清理，也不会把“读不到忽略规则”当成“没有忽略规则”。
- 只索引文本类文件：
  - 扩展名必须在 `includeExts` 中（默认含 `.md`、`.mdx`、`.txt`、`.rst` 及常见代码/配置扩展名）；
  - 跳过大于 `maxFileBytes`（默认 1MB）的文件；
  - 跳过包含 NUL 字节（`0x00`）的二进制文件。
- 符号链接：常规遍历不跟随任何符号链接；显式路径的最终分量或项目根以下的任一级祖先分量是符号链接时一律拒绝；同时对项目根与目标调用 `realpath`，若目标真实路径落在项目根之外（例如 `root/link/secret.md` 且 `link -> ../outside`），直接报中文错误并拒绝索引，不会读取根外文件。
- 增量逻辑：
  1. `mtime` 与 `size` 均未变：直接跳过（不读取、不分块、不嵌入）；
  2. 变化的文件重新分块，计算每块 `content_hash`；
  3. 已有相同 `content_hash` 的向量直接复用（同一文件的旧块、其他文件中的同内容块、同文件内的重复块都算）；
  4. 只有缺失哈希的内容才按 `batchSize` 分批请求 Ollama；
  5. 每个文件在嵌入全部成功后，才在一个事务里替换该文件的 `files` / `chunks` / 向量记录。
- 清理与扫描错误：文件被删除或不再可索引（例如变成二进制/超限、被 `.gitignore` 忽略）时，对应旧块和向量会被移除。使用 `mbvec index 子目录` 时，清理**只作用于本次目标范围**，不会误删范围外的索引。遍历中的 `ENOENT`（文件/目录在扫描期间消失）按不存在处理；`EACCES`、`EIO` 等无法确认状态的错误会记录为扫描错误，对应目录/文件加入保护范围，本轮判定失败（退出码 1）且**不清理保护范围内的旧索引**（其他可读文件仍可正常增量更新），权限恢复后重新运行即可恢复清理。
- 如果 Ollama 连接失败、模型不存在、请求超时或返回向量维度不符，本轮会立即中止并保留已完成文件；其他单个文件的嵌入失败（如某批 HTTP 500）只记为该文件失败，原索引不变。修复后重新运行 `mbvec index` 会继续补齐。

摘要字段（stdout）：

| 字段 | 含义 |
| --- | --- |
| 扫描文件数 | 通过忽略规则与扩展名过滤后发现的文件数（含随后因二进制/超限被跳过的文件） |
| 变更文件数 | 本次实际重新读取并分块的文件数（新增、`mtime/size` 变化，或分块配置变化导致的全量重处理） |
| 删除文件数 | 从索引中移除的旧文件数（源文件已删除或不再可索引），括号内为清理的旧块数 |
| 块数 | 本次结束后的索引总块数 |
| 新增嵌入 | 本次新请求嵌入模型计算的不同内容哈希数量 |
| 复用嵌入 | 本次重新处理的块中直接复用已有向量的块数（未变化而被整体跳过的文件不计入） |
| 失败数 | 失败的文件数，以及失败文件中未能完成嵌入的新块数（数据库写入失败时统计该文件全部块） |
| 跳过文件数 | 因超过大小上限或包含 NUL 字节被跳过的文件数（>0 时显示） |
| 扫描错误数 | 扫描目录/文件时的非 `ENOENT` 错误数（如 `EACCES`）；>0 时显示，相关范围保留旧索引且不清理 |

索引失败（有失败文件、扫描错误或中止）时退出码为 `1`，错误明细输出到 stderr；成功为 `0`。扫描错误以 `扫描错误：...` 输出到 stderr，文件处理/嵌入错误以 `错误：...` 输出。

### `mbvec search <查询内容> [--top N] [--json]`

- 用与索引相同的模型和配置嵌入查询，再在 `sqlite-vec` 中对 `chunk_vectors` 做余弦 KNN，返回最相似的 `N` 块（`--top` 默认 8）。
- 分数 `score` 为余弦相似度（`1 - cosine_distance`），越大越相关；查询向量与块向量归一化后由 `sqlite-vec` 计算。
- 文本输出格式：排名、分数、`相对路径:起止行`、小节行范围、标题路径、片段（约 200 字，超出加 `…`）。
- 查询内容含空格时建议加引号；多个位置参数会以空格拼接成一个查询。
- 错误场景（均为清晰中文错误、退出码非 0）：
  - 未找到 `.vec`：提示先运行 `mbvec init`；
  - 尚未建索引或索引为空：提示先运行 `mbvec index`；
  - 当前配置的模型/维度与索引记录不一致：提示改回配置或删除 `.vec/` 重建；
  - 连不上 Ollama：提示检查 `ollama serve` 与 `ollamaUrl`；
  - Ollama 返回 HTTP 404 或模型不存在：提示 `ollama pull <model>` 或修改配置；
  - 请求超时：提示检查 Ollama 状态或调大 `timeoutMs`。

`--json` 输出一个数组，每个元素字段如下：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `path` | string | 相对项目根目录的路径（`/` 分隔） |
| `startLine` | number | 块内容起始源码行（1-based，包含前置重叠所在行） |
| `endLine` | number | 块内容结束源码行 |
| `sectionStart` | number | 所属小节起始行（Markdown 为标题行；无标题前导为 1；纯文本为 1） |
| `sectionEnd` | number | 所属小节结束行（Markdown 为下一个同级或更高级标题的前一行） |
| `heading` | string | 标题路径，如 `安装 > 快速开始`；无标题时为 `""` |
| `score` | number | 余弦相似度，保留 6 位小数 |
| `snippet` | string | 块内容压缩空白后截断到约 200 字 |

### `mbvec status [--json]`

显示：项目根、`.vec` 路径、索引库路径与大小（`index.db` + WAL）、文件数、块数、当前配置的模型与维度、索引记录的模型与维度、配置一致性、分块配置指纹是否一致，以及完整配置项。尚未建索引时也能查看（显示 0 和提示）。`--json` 输出同名结构化对象。

### `mbvec install-skill [选项]`

把仓库内置技能 `skills/mbvec/SKILL.md` 复制到 agent 全局技能目录，便于 agent 在“记得意思但找不到关键词”时自动使用 mbvec。

- 默认（不带 `--agent`/`--dir`）：`auto`，只安装到本机已存在的 agent 技能目录（`opencode` → `~/.config/opencode/skills`，`claude` → `~/.claude/skills`，`codex` → `~/.codex/skills`，`agents` → `~/.agents/skills`）；一个都没有时报中文错误。
- `--agent <名>`：`opencode`、`claude`、`codex`、`agents`、`all`、`auto`，可重复；显式指定的 agent 目录不存在会自动创建。
- `--dir <目录>`：自定义技能根目录（安装到 `<目录>/mbvec/SKILL.md`）；只给 `--dir` 时不会安装到 agent 目录。
- `--json`：输出 JSON 数组，每项含 `agent`、`skillsRoot`、`skillFile`、`action`（`installed` / `updated` / `unchanged`）。
- 不访问网络，重复执行幂等；技能更新后重新执行会覆盖旧版。

### `mbvec --help` / `mbvec --version`

打印中文帮助 / 版本（`mbvec 0.1.0`）。子命令后跟 `--help` 也展示帮助。

退出码约定：`0` 成功；`1` 运行错误（索引失败、Ollama 不可达、未初始化等）；`2` 用法错误（未知命令/选项、缺少查询内容等）。

## 配置项（`.vec/config.json`）

`init` 会写入全部默认值；加载时缺失字段用默认值补齐，并校验类型与范围。

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `ollamaUrl` | `http://127.0.0.1:11434` | Ollama 服务根地址，请求 `${ollamaUrl}/api/embed` |
| `model` | `qwen3-embedding:0.6b` | 嵌入模型名 |
| `dimension` | `1024` | 向量维度，必须与模型输出一致；`vec0` 表按此维度建立 |
| `batchSize` | `16` | 单次 `/api/embed` 请求的块数 |
| `timeoutMs` | `120000` | 单批请求超时（毫秒） |
| `maxFileBytes` | `1048576` | 单文件大小上限（字节，默认 1MB） |
| `maxChunkChars` | `800` | 单块正文上限（字符数；Markdown 不含标题路径前缀） |
| `chunkOverlap` | `80` | 相邻块重叠约多少字符，必须小于 `maxChunkChars` |
| `includeExts` | 60 个常见扩展名 | 允许索引的扩展名，大小写不敏感，可带或不带点 |

**已有成功文件数据时更换模型或维度需重建**：只要索引里已有成功写入的文件/块数据，配置的 `model` 或 `dimension` 与 `meta` 中索引记录不一致时，`index` 和 `search` 会直接报错并提示删除 `.vec/` 目录后重新 `init` 和 `index`，不会静默混用不同向量空间的向量。

**空库或首次失败可直接修正配置**：`meta` 的 schema/模型/维度在第一个文件成功写入时与文件数据在同一事务提交，分块指纹只在本轮完整成功后写入。因此若首次索引在写入任何文件前就因模型不存在、维度不匹配等原因失败，或索引当前为 0 个文件/0 个块（空项目），直接修正 `model`/`dimension` 后重新运行 `index` 即可：空库的旧 `meta`、空表与空向量表会按新配置安全重建，不需要删除 `.vec/`。

**只修改分块相关配置**（`maxFileBytes`、`maxChunkChars`、`chunkOverlap`、`includeExts`）不需要手动删库：配置指纹变化后，下一次**全项目** `index` 会重新分块全部文件，并按内容哈希尽量复用旧向量。全局指纹只在“全项目范围且本轮完整成功（无中止、无失败文件、无扫描错误）”时更新；局部索引（如 `mbvec index docs`）绝不会更新全局指纹，所以之后必须再执行一次全项目 `index` 来补齐范围外文件的旧分块，范围外文件不会被误判为已是最新。只修改 `batchSize`、`timeoutMs`、`ollamaUrl` 不会触发重新分块。

## 分块规则

分块完全由确定性规则决定，不调用 LLM，同一文件内容在任何时候切出的块完全一致。

### Markdown（`.md` / `.mdx`）

- 行首匹配 `^#{1,6}\s` 的行视为 ATX 标题；`#A`、`####### A` 不算标题。不解析 setext 标题，也不识别代码围栏（围栏内以 `# ` 开头的注释行也会被当作标题）。
- 用层级栈维护标题路径，如 `一级 > 二级 > 三级`；遇到同级或更高级标题时弹栈。跳级标题也能正确拼接。
- 标题前的内容（包括 YAML frontmatter，不做特殊跳过）形成一个无标题前导小节，`heading` 为空，`sectionStart = 1`，`sectionEnd = 第一个标题行 - 1`。
- 每个标题小节的**直接正文**是从标题下一行到下一个任意级别标题的前一行；子标题的正文属于子小节。
- 小节的**范围** `sectionStart..sectionEnd` 从标题行到下一个同级或更高级标题的前一行（包含其所有子标题范围）。例如 H1 的小节会一直延伸到下一个 H1 之前；H2 延伸到下一个 H2/H1 之前。
- 小节正文为空时不产生块（例如只有标题、或标题后紧跟子标题）。
- 块内容 = `标题路径 + "\n" + 正文`（用于嵌入与展示）；无前导标题时不加前缀。
- `startLine` / `endLine` 指向块实际包含的源码行（正文行，**不是**标题行）；如果块带有来自上一块的重叠内容，`startLine` 是重叠内容所在的源码行。
- 正文超长时：
  1. 按空行把正文分段；每个短段落保持完整；
  2. 若单个段落超过 `maxChunkChars`，按句子结束符切分：`。！？；` 总是边界；英文 `. ! ? ;` 仅在后接空白、结尾、闭括号/引号或另一个终止符时才是边界（因此 `3.14`、`foo.bar` 不会被切开）；换行也是边界；
  3. 单句本身仍超过上限时才硬切（并避免切断 UTF-16 代理对）。
- 相邻块保留约 `chunkOverlap` 个字符的重叠，重叠内容取自同一小节的上一块末尾，作为新块的前缀；重叠开头若是空白会被跳过，因此实际重叠略短于 `chunkOverlap`。重叠不会跨小节。
- 重叠行号来自逐字符源码映射：块正文的每个字符都携带其原始源码行号，重叠前缀直接继承上一块对应字符的行号，而不是根据压缩空行后的正文反推。因此即使原文包含多个连续空行，且某次重叠的起点反复落在上一块自身的重叠前缀内（链式重叠），`startLine` / `endLine` 依然指向真实源码行，不会落到被压缩掉的空行上。
- 打包时每块至少包含一个新段落/句子；正文（含重叠前缀）通常不超过 `maxChunkChars`，但当下一个新段落/句子本身接近上限时，块可能比上限多出约一个重叠长度加段落分隔符（仍远小于 `maxChunkChars + chunkOverlap` 的量级）。

### 代码 / 纯文本（`.txt`、`.rst` 及其他 `includeExts` 扩展名）

- 按空行把非空行分组为块，整行不切断；块之间用空行分隔时仍保持准确源码行号。
- 不识别函数、类或 RST 标题，只做空行边界 + 行累积。
- 短块（整块 ≤ `maxChunkChars`）贪心合并到接近上限；新块会带上上一块末尾若干**完整行**作为重叠，总长度尽量不超过上限。
- 单个超长块按整行滑窗切分：每个窗口由上一窗口末尾若干整行（字符数约 `chunkOverlap`，至少 1 行，按整行对齐）加新行组成；空间允许时，首窗口还会带上上一块末尾的整行重叠。
- 单行本身超过 `maxChunkChars` 时仍不切开，会单独成块（可能超过上限，甚至没有可用的行级重叠）。
- `sectionStart = 1`，`sectionEnd = 文件逻辑行数`，`heading = ""`。
- `startLine` / `endLine` 是块展示内容（含重叠行）的首尾源码行。

行号约定：`a\nb\n` 视为 2 行；`startLine` / `endLine` 为 1-based；块的行范围包含其重叠内容对应行，便于直接返回上下文。

## 索引与存储原理

### 文件与数据库

- 索引目录：`项目根/.vec/`
- 数据库：`项目根/.vec/index.db`（WAL 模式，文件锁冲突时有 5 秒忙等待）
- 打开数据库时加载 `sqlite-vec` 原生扩展（`getLoadablePath()`），使用 `node:sqlite` 的 `DatabaseSync`。

SQLite 结构（`schema_version = 1`）：

```sql
meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)
  -- schema_version、model、dimension、config_fingerprint

files(path TEXT PRIMARY KEY, mtime REAL NOT NULL, size INTEGER NOT NULL, hash TEXT NOT NULL)
  -- hash 为整个文件内容的 SHA-256；path 为相对项目根的 POSIX 路径

chunks(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  section_start INTEGER NOT NULL,
  section_end INTEGER NOT NULL,
  heading TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  UNIQUE(path, chunk_index)
)

CREATE VIRTUAL TABLE chunk_vectors USING vec0(
  embedding float[dimension] distance_metric=cosine
);
-- chunk_vectors.rowid = chunks.id
```

- `content` 即用于嵌入和展示的完整块文本（Markdown 含标题路径前缀）；`content_hash = SHA-256(content)`，是向量复用的唯一依据。
- 所有 `chunk_vectors.rowid` 都等于对应 `chunks.id`，删除文件时先按 rowid 删向量，再删 `files`（级联删 `chunks`）。
- 索引大小状态为 `index.db` 与 `index.db-wal` 文件大小之和，不含临时共享内存文件。

### 增量与一致性流程

1. 发现文件：按忽略规则、硬排除目录、扩展名过滤；`mtime` 和 `size` 取自 `stat`。发现阶段的安全语义：
   - 任意层级的 `.gitignore` 读取/解析失败 → 立即抛出中文错误，`index` 中止，不打开数据库、不写入、不清理；
   - 显式目标经符号链接、真实路径落在项目根外或路径非法 → 立即抛出中文错误，不产生任何写入；
   - 目录不可读（`EACCES` 等）或文件 `stat` 失败且不是 `ENOENT` → 记入 `summary.scanErrors` 并把对应目录/文件加入 `protectedRules`；本次发现的其余文件可继续处理，但本轮判定失败（退出码 1），保护范围内的旧索引不参与清理；
   - 遍历中遇到 `ENOENT`（文件/目录在扫描期间消失）→ 按不存在处理，允许正常清理旧索引。
2. 打开数据库后先判断空库/有数据：
   - 若 `files` 或 `chunks` 非空（已有成功文件数据）：按原有规则校验 `meta.model`/`meta.dimension` 与 schema 版本，不一致立即报错；
   - 否则视为空库：先按当前配置重建空的 `meta/files/chunks/chunk_vectors`（纠正首次失败残留的向量表维度、清理空项目的旧 meta），此阶段不写入任何模型/维度信息。
3. 对每个发现文件（`forceAll` 在指纹缺失/变化/空库重建时为 true）：
   - 未强制全量且 `mtime`、`size` 与 `files` 记录相同 → 记为保留，跳过；
   - 超过大小上限 → 跳过，不读取（若旧索引存在，随后清理）；
   - 读取并检查 NUL 字节 → 跳过或继续；
   - 重新分块并计算 `content_hash`；
   - 用缺失哈希向 `loadVectorsByHashes` 查询旧向量（可跨文件复用）；
   - 只把缺失哈希的块内容批量交给 `Embedder`；
   - 全部向量就绪后，在一个 `BEGIN IMMEDIATE` 事务里替换该文件的旧记录；若 `meta` 尚无 schema/模型/维度（空库首次成功），同一事务顺带写入这三项。
4. 清理：只删除属于本次目标范围、本次未发现/不再可索引、且不在 `protectedRules` 保护范围内的 `files` 记录及其块向量。
5. 配置指纹：只有 `scopeRules` 为全项目（`all`）且本轮完整成功（未中止、无失败文件、无扫描错误）时才确认新指纹并写入 `meta.config_fingerprint`。局部索引、失败或存在扫描错误时保留旧指纹，下一次全量/重试仍会 `forceAll`；空项目完整成功时也会写入基础 `meta` 与指纹，但其 `files`/`chunks` 为空，之后仍按“空库可覆盖”处理。

嵌入失败（包括某一批失败重试后仍失败）发生在该文件的任何数据库写入之前，因此该文件保持旧版本状态；之前已成功的文件已经提交，不受影响。若在第一个文件成功之前就失败，则 `meta` 不会写入模型/维度，修正配置后可直接重试。下一次 `index` 会按 `mtime/size` 重新发现失败文件并补齐。连接失败、模型缺失、超时、维度不符视为致命错误，立即中止本轮，且不会更新配置指纹，避免把未完成迁移的旧块误判为最新。

### Ollama 调用

- `POST ${ollamaUrl}/api/embed`，请求体 `{ "model": "...", "input": ["块1", "块2", ...] }`，响应取 `embeddings: number[][]`。
- 每批最多 `batchSize` 条（默认 16）；每批超时 `timeoutMs`（默认 120s）。
- 每次请求失败后重试 1 次；重试前通过 `onRetry` 向 stderr 打印提示，最终失败会给出分类错误：
  - 连不上（fetch 失败）：`unreachable`，提示检查 Ollama 是否启动与 `ollamaUrl`；
  - HTTP 404 或模型不存在的错误文本：`model_missing`，提示 `ollama pull <model>`；
  - 超时 `timeout`；其他非 2xx 为 `http`；响应结构/维度异常为 `invalid_response` / `dimension_mismatch`。
- 测试可注入实现 `Embedder` 接口的假嵌入器（`embed(texts): Promise<number[][]>`），单元测试不依赖 Ollama。

## 测试

```bash
npm run typecheck     # tsc --noEmit
npm test              # node --test test/*.test.ts
```

单元测试覆盖：

- **分块**（`test/chunker.test.ts`）：Markdown 标题切分、标题路径、小节范围与前导内容；超长段落按段落/句子切分且不破句；重叠；单句硬切；行号；代码按行分组、整行不切断、超长滑窗重叠；单行超限；确定性；多连续空行 + 连续多次链式重叠的 `startLine`/`endLine` 精确回归。
- **增量索引**（`test/indexer.test.ts`）：`mtime + size` 未变跳过；内容变化只重嵌变化块；touch 复用；删除清理；嵌入失败不改动旧状态并可在下次补齐；致命错误中止与恢复；`.gitignore`/嵌套规则/生成目录/二进制/超限过滤；模型与维度冲突；分块指纹变化后全量重分块并复用向量；显式子路径/文件的局部清理。回归覆盖：`.gitignore` 不可读 fail-closed 且不改旧索引；不可读目录的扫描错误、保护范围与权限恢复后清理；局部索引不更新全局指纹、全量补切范围外文件；扫描错误阻止确认新指纹；显式符号链接祖先越界被拒绝；首次因模型不存在/维度不符失败后修正配置直接成功（含空向量表维度重建）；空项目修改模型/维度覆盖空库 meta。
- **检索**（`test/search.test.ts`）：受控向量的余弦 KNN 排序与中文查询命中；返回字段与片段截断；未建索引、空索引、模型/维度不一致、查询向量维度异常等错误；多空行 + 链式重叠块经检索返回准确 `startLine`/`endLine`/`snippet`。
- **Ollama 客户端**（`test/embedder.test.ts`）：分批、失败重试一次、stderr 回调、未启动 vs 404 vs 超时 vs 响应异常的分类与提示（假 fetch，不访问网络）。
- **文件发现、配置与 CLI**（`test/discovery.test.ts`、`test/config.test.ts`、`test/cli.test.ts`）：忽略规则层叠、显式路径范围、配置校验与指纹；`.gitignore` 不可读（根与嵌套）fail-closed；不可读目录扫描错误与 `protectedRules`；显式路径经符号链接指向根外/根内别名的拒绝；`init` 幂等与 `.gitignore` 换行处理；子目录向上复用工作区；`status --json`；`search` 的未初始化/未建索引提示；`index` 在 Ollama 不可达时的重试与退出码；CLI 对 `.gitignore` 不可读、目录不可读、符号链接越界路径的非 0 退出与中文错误输出。
- **技能安装**（`test/skill.test.ts`）：`auto` 只选择本机已存在的 agent 技能目录；显式 `--agent` 目录不存在也会创建；`--agent all` 与不支持的 agent 报错；只给 `--dir` 时仅安装到自定义目录；无可用目标时的中文错误；重复安装 `unchanged`、内容变化 `updated`；CLI `install-skill --dir --json` 输出与非法 `--agent` 用法错误。

真实 Ollama 冒烟（手动执行，不属于 `npm test`）：

```bash
TMP=$(mktemp -d /tmp/mbvec-e2e.XXXXXX)
# 在 $TMP 写入 markdown/代码样例后：
cd "$TMP"
node /path/to/mbvec/src/cli.ts init
node /path/to/mbvec/src/cli.ts index
node /path/to/mbvec/src/cli.ts search "早餐吃了什么" --top 3
node /path/to/mbvec/src/cli.ts search "生产环境发布流程" --json
rm -rf "$TMP"
```

## 目录结构

```text
mbvec/
├── src/
│   ├── cli.ts          # CLI 入口（shebang，可直接 node 运行）
│   ├── config.ts       # 默认配置、校验、配置指纹
│   ├── workspace.ts    # 向上查找 .vec、init、.gitignore 维护
│   ├── types.ts        # 共享类型
│   ├── chunker.ts      # 确定性 Markdown / 代码分块
│   ├── discovery.ts    # .gitignore 层叠、硬排除目录、扩展名与目标范围
│   ├── embedder.ts     # Embedder 接口、Ollama 客户端、重试与错误分类
│   ├── vector.ts       # 向量 BLOB 转换
│   ├── db.ts           # node:sqlite + sqlite-vec、schema、meta、向量复用查询
│   ├── indexer.ts      # 增量索引与按文件事务
│   ├── search.ts       # 查询嵌入、余弦 KNN、片段生成
│   ├── status.ts       # 状态汇总
│   └── skill.ts        # 内置 agent 技能安装（opencode/claude/codex/agents）
├── skills/
│   └── mbvec/
│       └── SKILL.md    # 随包分发的 agent 技能说明
├── scripts/
│   └── setup.ts        # 一键安装：npm link + install-skill
├── docs/               # 设计图文档：5 张 SVG + 图文档说明 README.md
│   ├── README.md
│   └── 01-architecture.svg … 05-index-swimlane.svg
├── test/               # node:test 单元/集成测试（假 embedder / 假 fetch）
├── icon.svg            # 项目图标（矢量源文件）
├── icon.png            # 项目图标（512×512，Paseo workspace 图标）
├── package.json
├── tsconfig.json
└── README.md
```

## 已知限制

- **只有语义向量检索**：不实现 BM25、关键词加权或混合排序。精确字符串/符号查找建议直接用 `rg`；语义检索对专有名词、短标识符的召回可能一般。
- **无 watch / 无后台服务**：文件变化后需手动重新运行 `mbvec index`，不做实时或定时增量。
- **只做项目内索引**：`.vec/` 属于当前仓库，不能跨项目/跨仓库检索；不提供全局索引或远程共享。
- **已有成功数据时更换模型或维度需重建**：索引已有文件/块数据时必须删除 `.vec/` 后重新 `init` 和 `index`，不会自动迁移向量。空库（0 文件、0 块）或首次索引在写入任何文件前失败时，修正 `model`/`dimension` 后可直接重新 `index`。修改分块参数会在下次全项目索引时自动重分块，但仍可能因 chunk 边界变化产生新嵌入；局部索引不会确认新指纹，需再跑一次全项目 `index` 才能完成全局配置迁移。
- **扫描错误会让本轮失败并保护旧索引**：目录/文件权限不足（`EACCES`）、`EIO` 等非 `ENOENT` 错误会记录到扫描错误、退出码为 1，且相关范围内的旧索引不会被清理；需要修复权限或存储问题后重新运行。显式路径经过项目根以下的任意符号链接都会被拒绝，只能索引符号链接指向的真实路径（且真实路径须位于项目根内）。
- **Markdown 解析是轻量确定性的**：只识别行首 ATX 标题；不支持 setext 标题；不解析代码围栏，围栏内形如 `# 注释` 的行会被当成标题；frontmatter 作为前导正文保留；标题中的行内链接/格式不会清洗。
- **`.rst` / `.txt` 与代码共用纯文本规则**：不解析 RST 标题结构或函数边界。
- **块大小是近似值**：`maxChunkChars` 按 JS 字符串 UTF-16 码元计数（常见中文/英文字符各算 1，emoji 等算 2）；Markdown 重叠前缀和段落分隔符可能让块正文略超上限；超长代码单行不切断，可能单独形成远大于上限的块。
- **二进制判断只检查 NUL 字节**：不含 NUL 但编码非法的文件会按 UTF-8 替换字符解码后进入索引；不做编码探测。
- **仅索引 `includeExts` 中的文件**：无扩展名的 `Makefile`、`Dockerfile` 等不在默认列表，当前 `includeExts` 只按扩展名匹配，无法纳入这类文件；PDF、Office、图片等非文本格式不支持。
- **硬排除目录不可配置**：`node_modules`、`dist`、`vendor` 等即使写进 `includeExts` 也不会扫描；如需索引其中文件请调整源码常量。
- **单进程写**：索引写入没有额外的跨进程协调；同一项目同时运行两个 `index` 可能因锁冲突失败（有 5 秒忙等待），建议串行执行。
- **索引体积**：1024 维 float32 向量约 4KB/块，加文本和 WAL，索引可能明显大于源文件；目前没有压缩或裁剪向量的选项。

## License

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

本项目采用 [MITNC-1.1（MIT + No Capture License）](LICENSE)：属于 source-available 许可（非 OSI 开源），允许包括商用在内的使用、修改与分发，仅对符合排除条款的 AI 实验室及其关联方不予授权。完整条款以 [LICENSE](LICENSE) 为准。
