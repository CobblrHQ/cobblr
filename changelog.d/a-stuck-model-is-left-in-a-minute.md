---
type: fix
scope: core-ai
date: 2026-11-26
---
On Google AI Studio, when the model a change is planned on takes the request and sends nothing, Cobb now moves to the next model after one minute instead of two. A model that is still thinking keeps its time: a working one starts answering well inside the minute.
