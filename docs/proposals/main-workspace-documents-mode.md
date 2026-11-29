# 主工作区最小模型

状态：已实施（A、B 两个切片），待应用内验收；未提交、未推送。
适用对象：`type: 'coordination'` 的主任务工作区。

## 1. 结论

主任务工作区就是一个普通工作区：

- 文档放在它自己的 worktree 里；
- 主内容始终是对话，没有顶层视图切换；
- 概览放进右上角的侧边栏，和文件、对话并列；
- 不显示「主任务工作区」这个标题；
- 没有「文档」页签、没有提交/推送、没有跨项目文档存储、没有迁移。

## 2. 为什么收敛

### 2.1 不变量

主工作区是顶层容器，不嵌套。文档只有一个归属：它自己的工作区目录。

`documentStorage` 存的是 `projectId + taskId`，而 task 属于某个主工作区。指向另一个 task，等于把文档挂进另一个主工作区，结构上不成立。所以这不是「暂时用不到」，而是模型不该存在。

### 2.2 使用证据（2026-11-28，本机）

- 当前 profile 的 coordinator 记录里，使用 `documentStorage` 的：0 条；使用 `documentPushTarget` 的：0 条。
- 主工作区管理分支只有一个空根提交，从没提交过文档。
- 工作区里的文档全部是 untracked，用户一直当普通文件用。
- 文档页签依赖 `documentWorkspace` 查询，查询失败时会把整个工作区挡住。

结论：文档提交、推送、跨项目存储、迁移都没有真实使用场景，属于提前抽象。

## 3. 收敛后的行为

| 表面 | 现在 | 收敛后 |
| --- | --- | --- |
| 顶层视图 | 概览 / 对话 / 文档 | 无；主内容始终是对话 |
| 标题栏左侧 | 「主任务工作区 / 任务名」 | 不显示「主任务工作区」标题 |
| 右上角 | 视图切换器塞在标题栏 | 文件 / 对话 / 概览三个侧边栏开关 |
| 右侧边栏 | Changes / Files / Conversations | Files / Conversations / Overview |
| 文件树 | 显示 Git 标记；按全局设置打开 diff | 只显示文件；不进 diff |
| 代码 Git | 有 diff 数字、PR、fetch/pull/push/publish | 全部隐藏 |
| 文档读写 | 文档页签 + MCP 专用工具 | 直接读写工作区里的文件 |
| 提交/推送 | 文档表单 | 无 |

概览不再是主区域的一个页签，而是右侧边栏的一个页签：

- `SidebarTab` 增加 `overview`；
- `TaskSidebar` 在主工作区渲染 `CoordinatorOverviewPanel`；
- 标题栏右上角的开关组按「文件 / 对话 / 概览」排列，主工作区不出现 Changes；
- 概览内容自带滚动，不再占据对话的主区域。

### 3.1 文档到底怎么读写

只有两类写入者，都不需要 MCP 写工具：

1. **用户**：侧边栏「文件」树或编辑器，直接改工作区里的文件。
2. **主工作区的 agent**：对话的 cwd 就是主工作区 worktree，直接用普通文件工具读写，例如 `docs/plan.md`。

MCP 的 `write_management_document` 是在「调用者不在工作区目录」时才有意义；主工作区对话本来就在目录里，所以这个工具是多余的，删除。

冻结快照也一起删除：现在只有一条历史快照（`SSO-首页改造方案.md` 的旧版本），原文还在工作区里且已经更新；单独再存一份旧副本没有意义。派活需要文档时，协调对话把相关内容直接写进任务 prompt。

## 4. 删除与保留

### 4.1 删除

前端：

- `coordinator-task-panel.tsx` 去掉顶层页签、`CoordinatorViewSwitcher` 和标题栏插槽；主内容始终是 `children`。
- 概览内容迁到新的 `CoordinatorOverviewPanel`，由 `TaskSidebar` 在 `overview` 页签渲染。
- `coordinator-documents-panel.tsx`、`coordinator-document-push.tsx`、`document-migration-form.tsx`、`document-storage-setup.tsx` 整文件删除。
- `SidebarTab` 增加 `overview`；标题栏右上角为主工作区提供「文件 / 对话 / 概览」开关。
- `task-titlebar.tsx` 不再显示固定的「主任务工作区」标题。

写入与派发：

- 删除 MCP 的 `write_management_document` 和 `read_management_document` 两个工具及 dispatch 分支。
- 删除 `create_task` 的 `document_refs` 参数，以及 `AssignedTask.documents`、冻结快照的读取和提示词。
- 派活需要文档时，协调对话直接把内容写进任务 prompt；不再复制快照、不再存副本。
- `CoordinatorService.writeDocument` / `readDocument`、`documentReferences`、`resolveDocumentRefs` 一并删除。
- 主工作区的 agent 直接用普通文件工具写 worktree；`get_main_agent_context` 和默认 AGENTS.md 的说明改成这条。

契约与服务：

- `coordination/api/contract.ts`：删除全部文档相关 procedure。
- `coordination/node/wire-controller.ts`：删除对应映射。
- `coordination/api/types.ts`：删除 `DocumentStorage`、`DocumentMigration`、`ManagementDocument`、`AssignedTask.documents`、`documentStorage`、`documentStorageHistory`、`documentPushTarget`、`documentMigration`、`getWorkspaceDocumentSource`。
- `coordination/node/coordinator-service.ts`：删除 `createDocumentStorage`、迁移、推送、提交、`createDocument`、`documentWorkspace`、`writeDocument`、`readDocument`、`documentRecord`、`assertDocumentAvailable`。
- `coordination/node/coordinator-documents.ts`：整文件删除。
- `coordination/node/workspace-agent-files.ts`：删除 `documentStorage` 相关上下文，文档说明改为普通文件。
- `main/bootstrap/boot/phases/services.ts`：删除 `CoordinatorDocuments` 和文档 checkout 解析。
- MCP 工具描述：删除两个文档工具。

测试：

- 删除文档存储、迁移、推送、写入、冻结快照相关用例。
- 更新默认 AGENTS.md 和 `get_main_agent_context` 的文本断言（如有）。
- 新增一条：派发任务的 prompt 可以携带文档内容，不再依赖 `document_refs`。

### 4.2 保留

- 主工作区的代码 Git 收口：无 Changes、无 diff 数字、无 PR、无分支发布。
- 文件树对主工作区不显示 Git 标记、不按全局设置进 diff。
- 普通代码任务行为不变。

## 5. 一条真实操作

打开主工作区：

```
CoordinatorTaskPanel（coordinator 任务）
  → 主内容 = 普通任务工作台（对话）
  → 右上角侧边栏开关：文件 / 对话 / 概览
  → 文件 → EditorFileTree（根 = 主工作区 worktree）
  → 概览 → CoordinatorOverviewPanel（工作区设置、Todo、任务）
```

Agent 写文档：

```
主工作区对话的 cwd = 主工作区 worktree
  → 直接用普通文件工具写 docs/plan.md
  → 文件立刻出现在侧边栏 Files 里
```

派活带文档：

```
create_task({ prompt: "……方案内容如下：<原文>……" })
  → worker 直接读 prompt
  → 不生成快照，不需要 read_management_document
```

## 6. 交付顺序

| 切片 | 内容 | 可独立验证 |
| --- | --- | --- |
| A | 删前端文档表面；概览进侧边栏；主内容只剩对话；隐藏代码 Git | 主工作区只有对话，右上角有文件/对话/概览，文件树可看可改 |
| B | 删两个文档 MCP 工具、`document_refs`、快照、契约、类型、服务和相关测试；更新 AGENTS.md 与 prompt 文本 | 没有文档工具和快照；`rg documentStorage\|document_refs\|ManagementDocument` 归零 |

A 可以先合，用户马上看到正确界面；B 是纯删除，单独 review 更清楚。

## 7. 验收

界面（当前主工作区，67 个文档）：

1. 主区域始终是对话，没有顶层「概览/对话/文档」切换。
2. 右上角只有「文件 / 对话 / 概览」；没有 Changes。
3. 标题栏不显示「主任务工作区」。
4. 文件树能列出 `docs/`、`archive/`，能打开、编辑、保存。
5. 没有 diff 数字、没有 PR、没有 fetch/pull/push/publish。
6. 全局「Open changed files as diff」打开时，点文档仍进编辑器。

Agent：

7. 主工作区对话可以直接写 `docs/x.md`，不需要任何 MCP 文档工具。
8. `write_management_document`、`read_management_document` 和 `document_refs` 都不再存在；派活文档只走 prompt。

检查：

9. `rg "documentStorage|documentPushTarget|DocumentMigration|document_refs|ManagementDocument|write_management_document|read_management_document"` 在业务代码中归零。
10. `tsgo --noEmit`（browser + node）、定向 Vitest、`oxfmt`、`oxlint` 通过。

## 8. 风险与非目标

- **非 Git 项目**：目录项目没有管理 worktree，本次不为它设计文档目录；主工作区只保留对话。需要时另做「工作区内置文档目录」，仍然属于自身工作区，不引入跨项目存储。
- **已有快照**：当前只有 `SSO 首页改造 / sso-login-page-restyle` 一条，内容是 `SSO-首页改造方案.md` 的旧版本（6,929 字节）；原文还在工作区里且已更新到 12,946 字节。删快照只丢这份旧副本，不导出、不迁移。
- **旧记录**：实现前先扫描所有 coordinator 记录；发现 `documentStorage` 只做只读兼容，不静默改变文档位置。
- 不做：自动提交、文档推送、跨项目存储、迁移、快照导出、代码基线、代码 PR。

## 9. 待确认

以下按推荐值实施：非 Git 项目暂时只保留对话；A、B 一起交付、不分开提交。

## 10. 实施记录（2026-11-28）

已实施，未提交、未推送。

前端：

- `coordinator-task-panel.tsx` 去掉顶层页签、视图切换器和标题栏插槽；`CoordinatorTaskPanel` 只保留协调事件订阅，主内容始终是 `children`。
- 新增 `CoordinatorOverviewPanel`，由 `TaskSidebar` 在 `overview` 页签渲染；`SidebarTab` 增加 `overview`，memento 枚举同步。
- 标题栏右上角为主工作区提供「文件 / 对话 / 概览」，不显示 Changes；固定标题「主任务工作区」已移除。
- 删除文档面板、推送、迁移、存储设置四个组件；删除 popout 的视图切换插槽。
- 文件树在主工作区不显示 Git 标记，也不按全局设置进入 diff。

后端：

- 删除两个文档 MCP 工具、`document_refs` 参数、冻结快照、`CoordinatorDocuments`、文档 procedure、服务方法和存储迁移。
- `parseRecord` 在解析旧记录后删除 `documentPushTarget`、`documentStorage`、`documentMigration`、`documentStorageHistory` 和 `tasks[].documents`；下次保存时落盘清除。
- 版本化 schema 保留旧字段定义，只用于读取历史记录。
- 默认 AGENTS.md 和任务提示词改为「工作区文档是普通文件，直接读写」。
- 项目删除不再检查文档存储引用。

验证：

- `tsgo --noEmit` 的 browser 与 node 配置通过。
- 定向 Vitest：coordination、agent-control、workbench、task chrome 共 27 个文件、244 项通过；`main-db` 的 coordinator service 3 项通过；popout 浏览器测试 2 项通过。
- 改动文件 `oxfmt` 通过；`oxlint` 通过。

未覆盖：

- 没有在当前运行的 Emdash 里手工验收；主进程和渲染进程都要重新构建或重启后生效。
- `tooling/*.mjs` 的 smoke 脚本仍引用已删除的 `document_refs` / 文档工具，属于后续清理项，不在本次类型检查范围内。
