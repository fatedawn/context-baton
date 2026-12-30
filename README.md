# context-baton

让下一个编程会话接着做。用一份短摘要保留目标、进度、约束和 Git 状态。Node.js 20+ 本地运行，无第三方运行时依赖。

[![CI](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml/badge.svg)](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-1.8.0-blue.svg)](./CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](./package.json)

[English](./README.en.md) · [接入指南](./SETUP.md#host-integration) · [历版更新](./CHANGELOG.md) · [安全说明](./SECURITY.md)

## 第一次使用

下载[最新版 ZIP](https://github.com/fatedawn/context-baton/releases/latest) 并解压。在解压目录运行以下命令。Windows 也可以双击 `start-windows.cmd` 运行合成演示。

```sh
node bin/context-baton.mjs demo
node bin/context-baton.mjs snapshot . --json
```

## 按宿主选择接入方式

| 宿主 | 能做什么 | 需要你做什么 |
|---|---|---|
| Orca | 配好钩子后可自动交接。受管任务由 Orca 回收 | 先用 `watch --once` 演练，确认后再启用写入 |
| T3 Code | v1.7.1 可读 CLI 和 MCP 的嵌套线程快照，生成脱敏交接单 | 没有可靠用量时手动交接。适配器不会发消息或重置线程 |
| Codex、Claude Code | 启动时读取已校验的交接状态 | 为目标项目选择性配置 SessionStart 并建立可信状态 |
| Deva、DeepSeek Harness | 按需获取 Git 快照并传递短摘要 | 由用户或宿主发起新会话，尚无专用自动切换适配器 |

只需手动交接时，不必启动监听器或生成看板。确认接收方拿到正确内容后再处理原会话。详见[宿主示例与限制](./SETUP.md#host-integration)。

## 已安装 CLI 后的常用命令

```sh
context-baton watch --status status.json --once --json  # 对已有状态文件演练一次
context-baton history --table                          # 查询可信交接记录
context-baton resources --json                         # 单次查看 Orca 资源
context-baton bench                                    # 复现 60 轮任务的估算模型
```

估算模型中的总输入从 644 万降至 288 万，取决于任务轮次、交接长度和切换阈值。实际节省量需根据宿主用量记录核算。

[18 秒 Orca 演示](https://github.com/fatedawn/context-baton/blob/v1.5.0/docs/context-baton-v131-real.gif) · [Orca 资源核对与重试](./SETUP.md#orca-resource-checks) · [LINUX DO 社区](https://linux.do) · [MIT 许可](./LICENSE)
