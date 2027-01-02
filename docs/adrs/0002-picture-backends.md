# Select the compositor independently of the encoder

A delivery codec describes the output stream. It says little about whether a timeline can be composited safely on the GPU. Some plans need exact source timestamps, retiming or color operations outside the Metal path. Starting a worker also costs more than it saves for small frames.

Use a common timeline sample for export and preview. Admit only [eligible plans](../ARCHITECTURE.md#which-path-runs) to Metal. If automatic composition fails, discard scratch output and retry once in software. Cancellation and exhausted budgets must still stop work. Keep delivery encoder selection independent.

This preserves software rendering for unsupported timelines and avoids changing delivery settings during fallback. The cost is maintaining two paths. Check frame agreement, failure cleanup and cancellation when changing either backend.
