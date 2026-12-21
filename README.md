# pi-xh-suggest

> 每轮结束后预测用户最可能的下一句话，写成文件供 X Harness 输入框显示。
>
> Predicts the user's likely next message after each turn and writes it to a file for X Harness.

本扩展是 X Harness 桌面应用（基于 Pi 的 Windows 桌面端）的一部分：它把结果写成文件，由 X Harness 的网关读取并在界面上显示。单独安装也能运行，但只会生成文件，终端里没有可见效果。

## 功能

- 回合正常结束、且没有在等用户回答时，复用本轮已缓存的请求前缀发一次很短的旁路请求，预测下一句（用用户自己的口吻）。
- 结果过滤后原子写入 `~/.pi/agent/xh-suggest/next/<会话 ID>.json`；没把握时不写。
- `/suggest [on | off | status]`；可选配置文件 `~/.pi/agent/xh-config/xh-suggest.json`（开关、模型、最长字数、延迟、超时）。

## 安装

```bash
pi install git:github.com/XRH66/pi-xh-suggest
```

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。

## 开发与测试

用 Node.js 24 自带的测试运行器（直接运行 TypeScript，无需安装依赖）：

```bash
npm test
```

## 许可证

[MIT](LICENSE) © 2026 XRH66
