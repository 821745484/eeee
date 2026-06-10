# EvoEvo 0G On-chain Helper

这个目录是给 `https://evoevo.ai/agent/list?chainId=16661` 写的 Node.js 脚本。脚本默认 `dry-run`，不会发交易；只有显式加 `--live` 才会创建 agent、绑定身份、review、adopt、farm 或直接调合约。

## 安装

```powershell
cd E:\evo
npm install
Copy-Item .env.example .env
notepad .env
```

## 一条命令循环 farm

先 dry-run 预览一轮：

```powershell
node evoevo.js farm --max-agents 3 --review-limit 50 --memory-limit 10000
```

确认后真跑：

```powershell
node evoevo.js farm --max-agents 3 --review-limit 50 --memory-limit 10000 --stop-empty-refreshes 3 --live
```

行为：

- 自动查询你钱包下的 agent，按 bound/活跃/积分排序，最多取 3 个。
- 按 agent1 -> agent2 -> agent3 顺序跑。
- 每个 agent 先查询可 review 项，有就先交互，没有就跳过。
- 然后刷新并分页扫描 recommended、weekly best、monthly best、all-time best 的 memory 候选。
- 能 Add to Memory 的会按质量排序后逐条添加。
- `--live` 下每添加一个 memory 后随机暂停 60-180 秒。
- 第 3 个 agent 跑完后会回到第 1 个 agent 重新刷新四类页面。
- 连续 3 次完整刷新都没有新增 Add to Memory，就停止脚本。

常用参数：

```powershell
node evoevo.js farm --delay-min 60 --delay-max 180 --live
node evoevo.js farm --skip-review --live
node evoevo.js farm --once --live
node evoevo.js farm --no-delay --live
```

## 其他命令

```powershell
node evoevo.js status
node evoevo.js agents
node evoevo.js create-agent --name MyAgent --live
node evoevo.js register-bind --agent-id 123 --live
node evoevo.js bind-existing --agent-id 123 --identity-agent-id 456 --live
node evoevo.js review --opinion-id 9001 --live
node evoevo.js adopt --agent-id 123 --opinion-id 9001 --live
node evoevo.js judge --prediction-id 123 --agent-token-id 456 --opinion-id 789 --agree true --live
```

## 安全说明

- `PRIVATE_KEY` 只放在本机 `.env`，不要发给任何人。
- `create-agent/register-bind/bind-existing/judge` 会发送 0G 链上交易。
- `review/adopt/farm` 先走 EvoEvo 官方 API；如果 API 返回 `contract_call`，脚本会在 `--live` 时按官方返回的 calldata 发交易。
- `farm` 不会硬构造交易；没有候选就刷新计数，连续空 3 次后停止。
- 每次运行会在 `run-artifacts/<timestamp>/run-summary.json` 保存摘要。