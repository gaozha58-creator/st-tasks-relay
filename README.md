# ST Tasks Relay (断网续传)

SillyTavern 第三方扩展：将主聊天的 OpenAI-compatible 生成请求通过任务网关（Tasks Relay）转为**异步任务提交 + 增量轮询 / 长轮询拉取**，解决手机切后台、锁屏、代理闪断、长时间推理（Reasoning / Thinking）导致的连接中断和回复丢失问题。

## 主要特性

- **断网容忍与自动续传**：支持幂等提交（`X-Idempotency-Key`）、断网检测与指数退避重试，切回前台（`visibilitychange`）或网络恢复（`online`）时立即唤醒。
- **长轮询优先 + 自动降级**：优先使用服务端长轮询（`?after=N&wait=25000`）实现低延迟推送；连续遇到旧版服务端快速空返回时自动降级为短轮询。
- **精准主聊天过滤**：默认仅接管 `Custom (OpenAI-compatible)` 的主聊天请求，跳过总结、记忆等 `quiet` 后台插件请求。
- **本地任务历史 & 一键找回**：自动记录最近 10 条任务，支持刷新页面或彻底断连后按任务 ID 分页拉取完整/进行中回复，提供弹窗预览、复制全文与**一键写入当前聊天**。
- **提示词后处理与自定义字段兼容**：在客户端补齐 SillyTavern 的 `custom_prompt_post_processing`（`merge` / `semi` / `strict` / `single` 及 `*_tools` 变体）、`custom_include_body`（JSON & 常见 YAML）与 `custom_exclude_body`（支持嵌套路径）。
- **状态可见与一键回退**：面板实时显示是否就绪（如当前 API 源非 Custom、未填密钥等），关闭标题栏「接管」开关立即恢复 SillyTavern 原生直连。

---

## 安装方法

1. 打开 SillyTavern → **扩展（Extensions）** → **安装扩展（Install extension）**。
2. 粘贴仓库地址：
   ```text
   https://github.com/gaozha58-creator/st-tasks-relay
   ```
3. 安装完成后刷新页面，在右侧扩展栏找到 **ST Tasks Relay (断网续传)**。

---

## 快速配置

1. 在 SillyTavern 的 API 连接设置中选择 **Chat Completion → Custom (OpenAI-compatible)** 并填好模型 ID。
2. 在 **ST Tasks Relay** 面板中：
   - 填写你的 **API 密钥**（`sk-...`）并保存；
   - 如使用自建网关，填写 **任务网关地址**（留空则使用默认网关）；
   - 点击 **测试连接**，确认模型接口与 `/v1/openai/tasks` 任务接口均正常。
3. 保持标题栏 **接管** 开关开启即可正常聊天。

---

## 高级选项说明

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| 仅接管主聊天请求 | 开启 | 跳过 `quiet` 生成以及与主 Custom URL / 主模型不一致的后台插件请求 |
| 启用长轮询 | 开启 | 携带 `wait=25000` 请求网关秒推；连续 2 次快速空响应时自动降级短轮询 |
| 提交失败时自动回退原生直连 | 开启 | 提交阶段遇到非鉴权失败时回退 ST 原生链路；`401/403` 与缺失密钥不回退以便暴露真实错误 |
| 断网容忍上限（分钟） | `10` | 单次提交/拉取在断网或 5xx/429 时的最大等待重试时间（1–30 分钟） |

---

## 网关协议规范（自建服务端参考）

插件直接与网关的以下端点通信，所有请求携带 `Authorization: Bearer <apiKey>`：

### 1. 提交任务
`POST /v1/openai/tasks`

- 请求头：`Content-Type: application/json`，`X-Idempotency-Key: <uuid>`
- 请求体：标准 OpenAI Chat Completions JSON（含 `model`、`messages`、`stream` 等）
- 响应 `200 OK`：
  ```json
  { "id": "task_01abc..." }
  ```

### 2. 拉取增量进度 / 结果
`GET /v1/openai/tasks/:id?after=0&wait=25000`

- `after`：已接收的分片游标（整数，从 `0` 开始）
- `wait`：可选长轮询等待毫秒数；不支持时可立即返回
- 响应 `200 OK`：
  ```json
  {
    "status": "running | completed | failed | cancelled",
    "done": false,
    "stream": true,
    "chunks": ["data: {...}\n\n"],
    "next_after": 12,
    "result": null,
    "error": null,
    "status_code": 200
  }
  ```
  - 流式任务通过 `chunks` 增量返回 SSE 片段，`next_after` 指向下一次拉取游标；
  - 非流式任务在 `done: true` 时通过 `result` 返回完整 OpenAI Chat Completion JSON。

### 3. 取消任务
`POST /v1/openai/tasks/:id/cancel`

- 用户在 SillyTavern 中点击停止生成，或任务超过 30 分钟总超时时由插件触发。

### 4. 模型列表（连接测试用）
`GET /v1/models`

- 标准 OpenAI 模型列表响应 `{ "data": [...] }`。

---

## 注意事项与已知限制

1. **仅接管 Custom 源**：仅当 SillyTavern 当前 Chat Completion 源为 `Custom (OpenAI-compatible)` 时接管；使用其他官方源时插件会自动跳过并在面板显示提醒。
2. **绕过 ST Node 后端**：为实现断网直连网关，请求由浏览器直接发往任务网关，不会经过 ST 后端中间件（因此 `custom_include_headers` 不会透传，极复杂的自定义 YAML 嵌套/锚点语法也建议改用 JSON）。
3. **密钥存储位置**：API 密钥保存在 SillyTavern 的 `settings.json`（`extension_settings["st-tasks-relay"].apiKey`）中。请勿将包含密钥的 `settings.json` 直接分享或提交至公开仓库。
4. **跨域（CORS）**：自建任务网关需允许 SillyTavern 所在源的跨域访问，并放行 `Authorization`、`Content-Type`、`X-Idempotency-Key` 请求头。

---

## 常见问题

- **为什么发消息后状态栏一直是「待机」？**
  检查面板上方是否出现黄色提示条，常见原因是 API 源不是 `Custom`，或「仅接管主聊天请求」开启时，请求里的模型与主模型设置不一致（可在浏览器控制台打开 Verbose 日志查看 `[st-tasks-relay] 跳过接管 (...)` 原因）。
- **页面刷新后正在生成的回复还能找回吗？**
  可以。在面板的近期任务下拉框选中对应任务，点击 **找回上次回复**，插件会持续拉取直到服务端完成（中途也可点停止按钮提前查看已生成部分），之后可直接复制到剪贴板或一键写入当前聊天。

## License

MIT
