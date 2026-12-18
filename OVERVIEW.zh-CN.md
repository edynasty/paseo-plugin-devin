通过 Agent Client Protocol（ACP）将 Cognition Devin CLI 接入 Paseo，并按 Devin 原生交互对齐模型与 Fusion 切换。

## 功能说明

- 注册基于 `devin acp` 的 `Devin`（`devin-acp`）Provider。
- 按 Devin 原生结构整理模型列表（`Adaptive`、`Fusion`、推荐模型与其他模型族），避免底栏显示过长且带默认档位后缀的原始组合名。
- 结合 `devin models list --format json` 快速补全每个模型各自的思考档位与推理速度选项（`Standard` / `Fast` / `Ultrafast`），无需逐个模型串行探测 ACP。
- 将数十个 Fusion 预组合收敛为单一 `Fusion` 入口，提供独立的 `Lead`、`Effort`、`Sidekick`、`Fast Mode` 选项，并在输入区提供贴近 Devin.app 风格的模型选择弹窗（含成本档位徽章、Sidekick 成本标识、Fast 价格对比与分项单价卡片）。
- 结合本地 Devin CLI 会话用量与模型单价实时计算会话与单轮 USD 花费，原生接入 Paseo 上下文面板（`Session cost` / 会话指标）与每轮回复底部的统计指标。

## 前置条件

- 在运行 Paseo daemon 的主机上已安装 Devin CLI（`devin`）并完成 `devin auth login` 登录。
- 需要 Paseo 0.18.0 及以上版本。
- 作为独立 Provider（`devin-acp`）运行，不影响现有内置或自定义的 `devin` 配置及正在运行的会话。

## 数据与权限

- 在 daemon 主机上调用本地 `devin` 命令读取版本、登录状态、模型目录并启动 ACP 会话，并以只读方式读取本地 `~/.local/share/devin/cli/sessions.db` 用于统计会话及单轮 token 花费。
- 对话内容、工作区文件与工具结果经由已登录的本地 Devin CLI 发送至 Devin 服务，遵循你所使用 Devin 账号的数据政策。
- 插件本身不存储凭据，也不向第三方发送额外数据。
