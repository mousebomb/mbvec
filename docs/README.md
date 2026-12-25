# mbvec 图文档：快速看懂完整设计与流转

> 面向第一次接触 mbvec、想快速建立整体心智模型的读者。
> 本目录包含 5 张独立静态 SVG，**浏览器直接打开即可查看**（可缩放、无外部依赖）；下方每张图同时给出原图链接与预览。

## 30 秒速览

**mbvec 是什么？** 一个项目内本地语义检索 CLI：在本机 Ollama 嵌入模型与 `sqlite-vec` 之上，把项目里的 Markdown / 代码切成块、算向量、存进项目根的 `.vec/index.db`，再用自然语言检索相关片段。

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

## 图文档导航

| 图 | 文件 | 回答什么问题 | 推荐阅读时机 |
| --- | --- | --- | --- |
| 图 1 设计架构图 | [01-architecture.svg](./01-architecture.svg) | 有哪些模块、源码文件怎么分工、数据存哪里、依赖谁？ | 第一张看，建立全局地图 |
| 图 2 index 增量索引流程图 | [02-index-flow.svg](./02-index-flow.svg) | 一次 `mbvec index` 如何扫描、判断变更、分块、复用/嵌入、入库、清理、确认指纹？ | 想理解索引生命周期时 |
| 图 3 search 查询流程图 | [03-search-flow.svg](./03-search-flow.svg) | 查询如何变成向量、如何做余弦 KNN、如何回表并生成片段？ | 想理解检索路径与错误分支时 |
| 图 4 init / status 流程图 | [04-init-status-flow.svg](./04-init-status-flow.svg) | `init` 初始化了什么？`status` 检查了什么？附带的 `install-skill` 怎么工作？ | 第一次使用或排查环境时 |
| 图 5 index 多单元泳道时序图 | [05-index-swimlane.svg](./05-index-swimlane.svg) | CLI 进程、文件系统、SQLite、Ollama 在 index 中谁先谁后、请求/返回什么？ | 想按“时间顺序”看协作时 |

### 推荐阅读顺序

**图 1 → 图 2 → 图 5 → 图 3 → 图 4**

- 先看图 1 认清模块与存储，再看图 2 理解索引数据流；
- 图 5 把图 2 的流程按四个参与者重排成时序，适合对照理解“谁调用了谁”；
- 图 3 是查询路径，图 4 补齐初始化、体检与技能安装。

---

## 图 1：设计架构图

[打开原图 SVG](./01-architecture.svg)

![mbvec 设计架构图](./01-architecture.svg)

**读图要点：**

- 蓝色是入口/编排（`src/cli.ts`），青色是核心逻辑模块，紫色是 SQLite 存储，橙色是本地 Ollama，绿色是本地文件系统。
- `src/cli.ts` 只负责解析子命令、组装模块、格式化输出与退出码；真正的业务在 `indexer.ts`、`search.ts`、`discovery.ts`、`chunker.ts` 等模块。
- `src/db.ts` 是所有 SQLite 访问的统一出口：加载 `sqlite-vec` 扩展、建表/重置空库、事务、向量复用查询、KNN 回表。
- `src/skill.ts` 与 `scripts/setup.ts` 是旁路：只负责把 `skills/mbvec/SKILL.md` 安装到 agent 全局技能目录，不参与索引。
- 共享类型（`MbvecConfig`、`RawChunk`、`SearchResult` 等）集中在 `src/types.ts`。

## 图 2：index 增量索引流程图

[打开原图 SVG](./02-index-flow.svg)

![index 增量索引流程图](./02-index-flow.svg)

**读图要点：**

- **发现阶段是安全闸门**：显式路径符号链接/越界、`.gitignore` 读取失败会直接中止；`EACCES/EIO` 等扫描错误记录到 `scanErrors` 并把范围加入 `protectedRules`，本轮失败但旧索引不清理。
- **快路径**：`!forceAll && mtime/size 未变` 的文件直接 `seen.add` 跳过，不读文件、不分块、不嵌入。
- **按内容哈希复用**：`content_hash = sha256(完整块 content)`（Markdown 含标题路径前缀）；缺失哈希才去重后请求 Ollama。
- **事务落库**：先把该文件缺失的嵌入全部拿到，成功后才在 `BEGIN IMMEDIATE` 事务里替换旧记录；首个成功文件与基础 `meta`（schema/model/dimension）同事务写入。
- **清理与指纹**：只清理 `scopeRules` 内、不在 `seen`、不在 `protectedRules` 的旧路径；全局指纹只在全项目范围且本轮完整成功时更新。

## 图 3：search 查询流程图

[打开原图 SVG](./03-search-flow.svg)

![search 查询流程图](./03-search-flow.svg)

**读图要点：**

- 未建索引、索引为空、模型/维度与 `meta` 不一致等错误都在调用 Ollama **之前**发生，省掉无意义请求。
- 查询向量与文档块使用同一模型、同一维度（默认 1024），并经过同样的 `validateEmbeddings()` 校验。
- SQLite 查询分两步：先在 `chunk_vectors` 上做 `embedding MATCH ? AND k = ?` 的余弦 KNN，再按 `rowid = chunks.id` 回表取块文本、标题路径与行号。
- `score = 1 - cosine_distance`，保留 6 位小数；`snippet` 约 200 字；`path` 是相对项目根路径。

## 图 4：init / status 流程图（附 install-skill）

[打开原图 SVG](./04-init-status-flow.svg)

![init / status / install-skill 流程图](./04-init-status-flow.svg)

**读图要点：**

- `init` 可以重复执行：向上复用已有 `.vec`；已有 `.gitignore` 缺少 `.vec/` 时按换行规则追加；已有 `config.json` 不覆盖；**不会创建 `index.db`**。
- `status` 只读：数据库不存在时给出未建索引状态；存在时读取 `meta`、统计文件/块/大小，并比较模型、维度、schema 与分块指纹。
- `install-skill` 只做本地文件复制，幂等（内容相同则 `unchanged`），与 `.vec/index.db` 无关。

## 图 5：index 多单元泳道时序图

[打开原图 SVG](./05-index-swimlane.svg)

![index 多单元泳道时序图](./05-index-swimlane.svg)

**读图要点：**

- 四条泳道分别是：**CLI 进程**（所有进程内逻辑：cli / indexer / discovery / chunker / embedder 客户端 / db 调用）、**文件系统**、**SQLite index.db**、**本地 Ollama 服务**。
- 实线箭头是请求/调用，虚线箭头是返回/读取结果；CLI 进程内的卡片是进程内步骤。
- 循环区间 ⑤–⑪ 对每个发现文件重复：读文件 → 分块 → 查复用向量 → 缺失则请求 Ollama → 校验 → 单文件事务 → 累加计数。
- 循环结束后依次：清理旧文件（⑫）→ 有条件的指纹确认（⑬）→ 输出摘要并关闭数据库（⑭）。

---

## 关键概念小抄

| 概念 | 源码位置 | 一句话解释 |
| --- | --- | --- |
| `.vec/` | `workspace.ts` | 项目本地工作区目录：`config.json` + `index.db`；根 `.gitignore` 确保忽略 |
| `config_fingerprint` | `config.ts` | 只由 `maxFileBytes / maxChunkChars / chunkOverlap / includeExts` 计算的 SHA-256 |
| `forceAll` | `indexer.ts` | 指纹缺失/变化或空库重建时为 true：忽略 `mtime+size` 快路径，重新分块所有发现文件 |
| `content_hash` | `indexer.ts` / `chunker.ts` | `SHA-256(完整块 content)`；Markdown 的 content 前置标题路径，是复用向量的唯一依据 |
| `seen` | `indexer.ts` | 本轮已保留/已更新的路径集合；清理阶段只可能删除不在 `seen` 中的旧记录 |
| `scopeRules` | `discovery.ts` | 本次清理范围：`all`（全项目）/ `dir`（子目录）/ `file`（单个文件） |
| `protectedRules` | `discovery.ts` | 因扫描错误（非 ENOENT）无法确认状态的目录/文件范围，禁止清理 |
| `scanErrors` | `discovery.ts` / `types.ts` | 扫描阶段错误集合；非空时本轮失败（exit 1）、不确认指纹 |
| `chunk_vectors` | `db.ts` | `vec0` 虚拟表：`float[dimension]`、`distance_metric=cosine`；`rowid = chunks.id` |
| 基础 `meta` | `indexer.ts` | `schema_version / model / dimension`；首个成功文件与文件数据同事务提交；空库不锁定 |
| `fullScope + 完整成功` | `indexer.ts` | 只有“全项目范围 + 无中止 + 无失败文件 + 无扫描错误”才写全局配置指纹 |
| `EmbeddingError.kind` | `embedder.ts` | `unreachable` / `model_missing` / `timeout` / `http` / `invalid_response` / `dimension_mismatch` |

## 源码与图示对应

| 源码文件 | 主要职责与入口函数 | 出现在 |
| --- | --- | --- |
| `src/cli.ts` | 子命令解析、参数校验、文本/JSON 输出、退出码 | 图 1–5 |
| `src/workspace.ts` | `findWorkspace`、`requireWorkspace`、`initWorkspace`、`ensureGitignore` | 图 1、2、4、5 |
| `src/config.ts` | 默认配置、校验、`computeConfigFingerprint` | 图 1、2、3、4 |
| `src/discovery.ts` | `discoverFiles`：忽略规则层叠、硬排除、符号链接/realpath、扫描错误保护 | 图 1、2、5 |
| `src/chunker.ts` | `chunkFile` → `chunkMarkdown` / `chunkPlainText`：确定性分块与逐字符重叠行号 | 图 1、2、5 |
| `src/indexer.ts` | `indexProject`：增量判断、复用/嵌入、单文件事务、清理、指纹 | 图 1、2、5 |
| `src/vector.ts` | `float32ToBlob` / `blobToFloat32` | 图 1、2、3、5 |
| `src/db.ts` | 打开/只读连接、schema、重置空库、事务、`loadVectorsByHashes`、删除、KNN 支撑 | 图 1、2、3、5 |
| `src/embedder.ts` | `Embedder` 接口、`OllamaEmbedder`、重试/超时/错误分类、`validateEmbeddings` | 图 1、2、3、5 |
| `src/search.ts` | `searchProject`、`makeSnippet` | 图 1、3 |
| `src/status.ts` | `getStatus` | 图 1、4 |
| `src/types.ts` | `MbvecConfig`、`RawChunk`、`SearchResult`、`IndexSummary` 等共享类型 | 图 1 |
| `src/skill.ts` + `scripts/setup.ts` | `installSkill`、技能目录解析、`npm run setup` | 图 1、4 |
| `skills/mbvec/SKILL.md` | 内置 agent 技能文档（`install-skill` 的复制源） | 图 4 |

## 最容易误解的 4 个点

1. **第二次 `index` 什么都没做，不是失效**：`changedFiles=0`、`newEmbeddings=0` 正是 `mtime+size` 快路径生效；未变化而被跳过的文件不计入“复用嵌入”。
2. **`index docs` 只是局部索引**：它不会清理 `docs/` 之外的索引，也**不会**更新全局配置指纹；改分块参数后需要再跑一次全项目 `mbvec index` 才完成迁移。
3. **“首次失败改配置”与“已有数据后换模型”不同**：`meta` 的模型/维度在首个成功文件事务中才写入；空库或首次写入任何文件前失败，修正配置可直接重试。已有文件/块数据后再换模型或维度，必须删除 `.vec/` 重建。
4. **Markdown 块的行号包含重叠内容所在行**：重叠前缀直接继承上一块对应字符的原始源码行号，即使原文有多个连续空行、发生多次链式重叠也不会漂移。

## 维护说明

- 本目录只包含图文档（5 个 SVG + 本 README），不修改 `src/` 代码，也不参与运行时。
- 图示基于当前 `main` 分支实现整理；如果调整数据流、表结构、指纹规则、错误分支或 CLI 子命令，请同步更新对应 SVG 与本页小抄。
- 所有 SVG 均为静态矢量图，可直接在浏览器中打开、缩放或打印。
