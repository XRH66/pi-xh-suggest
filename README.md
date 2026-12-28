> **本仓库已停止更新，11 个扩展合并到了 [oxherd-extensions](https://github.com/XRH66/oxherd-extensions)。** 换过去要先卸掉这个，否则会加载两遍：
>
> ```bash
> pi remove git:github.com/XRH66/pi-xh-suggest
> pi install git:github.com/XRH66/oxherd-extensions
> ```
>
> 只想用其中几个，见[新仓库的说明](https://github.com/XRH66/oxherd-extensions#只用其中几个)。
>
> This repository is archived. Development continues in [oxherd-extensions](https://github.com/XRH66/oxherd-extensions).

# pi-xh-suggest

> 每轮结束后预测用户最可能的下一句话，写成文件供 Oxherd 输入框显示。
>
> Predicts the user's likely next message after each turn and writes it to a file for Oxherd.

本扩展是 Oxherd 桌面应用（基于 Pi 的 Windows 桌面端）的一部分：它把结果写成文件，由 Oxherd 的网关读取并在界面上显示。单独安装也能运行，但只会生成文件，终端里没有可见效果。

## 功能

- 回合正常结束、且没有在等用户回答时，复用本轮已缓存的请求前缀、补上助手的最后一条回复，发一次很短的旁路请求，预测下一句（用用户自己的口吻）。
- 结果过滤后原子写入 `~/.pi/agent/xh-suggest/next/<会话 ID>.json`；没把握时不写。
- `/suggest [on | off | status]`；可选配置文件 `~/.pi/agent/xh-config/xh-suggest.json`（开关、模型、最长字数、延迟、超时）。

## 在 Oxherd 里

默认带。目前 Oxherd 的界面还按它在的情况显示，不要单独关掉。不带它时，不再预测用户下一句话。

## 安装

```bash
pi install git:github.com/XRH66/pi-xh-suggest
```

更新：`pi update git:github.com/XRH66/pi-xh-suggest`。改动见 [CHANGELOG.md](CHANGELOG.md)。

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。

## 配置

设置写在 `~/.pi/agent/xh-config/xh-suggest.json`，下一轮对话生效；没写的先看环境变量，再用默认值：

```json
{ "values": { "model": "" } }
```

| 键 | 默认 | 取值 | 环境变量 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `enabled` | `true` | `true` / `false` | `XH_SUGGEST_ENABLED` | 每轮结束后预测下一条输入。关闭后不再预测 |
| `model` | 跟随当前会话 | `服务商/模型` | `XH_SUGGEST_MODEL` | 预测模型。跟随当前会话最节省。指定模型时仅参考最近 6 轮对话，模型不可用时跳过，不会改用当前会话的模型。 |
| `maxChars` | `50` | 10–120 | `XH_SUGGEST_MAX_CHARS` | 预测最长字数。预测内容超过该字数时丢弃，按字符计算，表情计为一个字 |
| `delaySeconds` | `2` | 0–10 | `XH_SUGGEST_DELAY_SECONDS` | 每轮结束后的预测等待时间（秒）。每轮结束后等待该时长再发送预测请求，等待期间发送消息或开始新一轮则取消 |
| `timeoutSeconds` | `8` | 3–30 | `XH_SUGGEST_TIMEOUT_SECONDS` | 预测请求超时（秒）。预测请求超过该时长仍未完成则放弃，不显示错误 |

设置文件里写了的优先于环境变量。本扩展把有效值与来源写到同目录的 `xh-suggest.schema.json`。

## 代码结构

| 文件 | 内容 |
| :--- | :--- |
| `index.ts` | 接 Pi 的事件，判断要不要预测，注册命令 |
| `requestCapture.ts` | 记下主对话最后一次请求（只读） |
| `backgroundWork.ts`、`sessionHold.ts` | 是否还有后台任务在跑、是否在等用户或收尾检查没过 |
| `sideRequest.ts` | 发预测请求，随时可以取消 |
| `suggestionText.ts` | 给模型的要求，以及哪些回答可以用 |
| `predictionStore.ts` | 写入、删除、清理预测文件 |
| `settingsState.ts`、`xhConfig.ts`、`extensionSettings.ts` | 当前生效的设置与状态显示、设置项定义、读取与校验 |
| `sessionBranch.ts` | 读会话编号和最近的消息 |
| `testKit.ts` | 测试共用的搭场景代码 |

## 开发与测试

用 Node.js 24 自带的测试运行器（直接运行 TypeScript，无需安装依赖）：

```bash
npm test
```

## 许可证

[MIT](LICENSE) © 2026 XRH66
