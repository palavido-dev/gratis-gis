# @gratis-gis/network-trace

Pipe network tracing for water, sewer and storm networks. Give it pipes,
valves and (for sewer and storm) structures in planar metres. It works out
what is connected, cuts the network at every valve, and answers "shut off
here": the valves to close and the pipe that goes out of service.

Pure TypeScript with no dependencies, so the portal API, the web apps and the
field engine can all run the same code.

Design and the evidence behind every rule:
[docs/design/utility-network-tracing.md](../../docs/design/utility-network-tracing.md).

## The rules in one place

- Pipe ends within 0.5 m of each other are connected.
- Lines that cross are never connected.
- In water, a pipe end touching the side of another pipe joins it (a tee).
  In sewer and storm it joins only where a structure sits at that spot.
- A valve closes the pipe it sits on, at the spot it sits. Where several
  pipes meet at a valve, the pipe the record names wins, then a pipe that
  ends there (so a through main stays whole), then the nearest to the
  centimetre, then the lower pipe id. Never the order features arrive in.
  When the data cannot settle which pipe it is, the valve is flagged and
  every isolation that uses it carries a warning.
- A valve with no pipe beyond it (a stub-out) is reported as end of line, not
  listed as a valve to close.
- A valve that is already shut in normal operation is always a boundary and
  is never asked to be closed.

```ts
import { buildNetwork, isolate } from '@gratis-gis/network-trace';

const net = buildNetwork({ kind: 'water', pipes, valves });
const result = isolate(net, { pipeId: 'main-4521', position: 40 }, { inoperableValves: ['V-77'] });
// result.valvesToClose, result.pipeIds, result.length (metres)
```

Anything touching a pipe within the tolerance of its end belongs to that end,
never to the nearest side of a valve cut. `src/valve-cuts.spec.ts` guards
that rule.
