# 关于本分支

[English](./FORK.md) | 简体中文

Binturong 是 [T3 Code](https://github.com/pingdotgg/t3code) 的一个独立维护的社区分支。T3 Code 是
[T3 Tools Inc.](https://t3.codes)（Ping）开发的开源编码智能体控制台。本页说明 Binturong 与上游的关系，
尤其是在用户数据上的立场。

## 与上游的关系

- **不存在隶属关系。** Binturong 不是由 T3 Tools Inc. 发布、背书或支持的。"T3 Code"、"T3"、"T3 Connect"
  是上游项目的名字，这里只用来说明分支来源。Binturong 是本分支自己的名字。
- **同一份许可。** Binturong 与上游一样采用 MIT 许可发布。[`LICENSE`](./LICENSE) 中原始的版权声明原样保留，
  git 提交历史也完整保留，每一份贡献都记在原作者名下。
- **独立分发。** Binturong 的发布包只来自
  [`shiy08166-lab/binturong/releases`](https://github.com/shiy08166-lab/binturong/releases)。Binturong 不会发布到
  上游的 npm 包、Apple App Store 或 Google Play，桌面版的更新检查也只指向本仓库。
- **有来有往。** 上游的修复会带着原始提交说明和 `(cherry picked from commit …)` 尾注摘过来。Binturong 新增的
  部分同样是 MIT，上游随时欢迎拿回去。

## Binturong 改了什么

Binturong 的存在是为了快速试上游还没做的想法。最主要的新增是 **HQ**：让多个智能体和人一起在房间里协作做任务，
配有主持人智能体、智能体之间的交叉复核、一个"需要你处理"的收件箱、常驻规则和跟进提醒。产品的其余部分与
[文档](./docs/README.md) 描述一致。

除了功能，本分支还改了产品在数据上的默认值：

- 产品使用遥测**默认关闭，并且不随包携带上报目的地**（见下文）。
- **不随包携带**上游的分析 key 和上报域名。
- 品牌、安装位置、协议处理器（`binturong://`）和命令行启动器（`binturong`）都是 Binturong 自己的，
  所以它能和 T3 Code 并存安装、互不影响。

## 用户数据

- **在你自己的机器上运行。** Binturong 是本地优先的：会话线程、项目文件和智能体的运行记录都留在运行服务端的
  那台电脑上。HQ 房间和主持人同样运行在你的机器上。
- **Binturong 没有自己运营的服务器。** 本项目没有账号系统、没有中继、没有分析数据的接收端，也没有用户数据库。
  这个 GitHub 仓库是它唯一的基础设施。
- **模型请求是你自己的。** 提示词从你的机器直接发给你登录的 AI 供应商（Anthropic、OpenAI、智谱、本地模型等）。
  Binturong 不代理、不转售，也看不到这些请求。
- **使用遥测默认关闭，且不随包携带上报目的地。** 只有当你设置 `T3CODE_TELEMETRY_ENABLED=true` **并且**提供自己的
  `T3CODE_POSTHOG_KEY` 和 `T3CODE_POSTHOG_HOST` 时，Binturong 才会发送产品使用事件。缺任何一项都不会发送。
  事件里从不包含提示词、回复或文件内容（[详情](./docs/user/telemetry.md)）。
- **没有接通上游的云服务。** T3 Connect（T3 Tools 的账号系统和中继）的代码是从上游继承来的，但 Binturong 的
  发布包不携带它的地址和密钥，所以除非你自己部署并配置，这些功能不会生效。远程访问请走局域网、Tailscale 或 SSH
  （[远程访问](./docs/user/remote-access.md)）。
- **没有移动端 App。** 上游 iOS / Android 应用的崩溃与诊断上报对 Binturong 不适用，Binturong 不发布移动端应用。
  网页界面可以在手机浏览器里使用。

## 问题

请在本仓库开 Issue。如果是上游产品本身的问题，请联系 [T3 Tools](https://t3.codes)。
