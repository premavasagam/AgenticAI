# Agent logs

Real runs of the Paper Scout agent. Each run has:

- `<time>_<query>.md`: the reasoning chain, the final answer and the full conversation the model saw (query, every LLM reply, every tool call and tool result), plus the system prompt.
- `<time>_<query>.json`: the same run as data.

[`INDEX.md`](INDEX.md) lists every run with the tools the agent used. It is rebuilt after each CLI run, or with `python python/agent.py --index`.
