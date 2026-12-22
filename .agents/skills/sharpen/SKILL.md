---
name: sharpen
description: "Make a task deeper, not bigger, then rewrite the prompt. Use for /sharpen."
disable-model-invocation: true
---

I want a deeper version of this task, not a bigger one. Before rewriting it, do four things:

1. Say what a top professional in this field would do here that I'm not asking for.
2. Name the rawest material they would start from instead of what has already been digested for me.
3. Name the specific methods and tools they would use.
4. Say what, other than you or me, would show the result is right.

Then rewrite my prompt to ask for exactly that.

Have the rewritten prompt ask the agent to prototype any choice an experiment can settle and recommend an option based on what it observed. Leave product or preference choices that no experiment can settle for me to make.

Before adding a question, apply the answers already given. Could two choices still satisfy those answers and lead to different acceptance criteria? If the answer is no, carry the decision into the rewrite. If an open question already covers the choice, refine it in place and keep its identifier when supplied. Ask separately only for an independent decision or a new conflict with an earlier answer. For a conflict, explain what changed and ask only about the part that needs reconsideration.
