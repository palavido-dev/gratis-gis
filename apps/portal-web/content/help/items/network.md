---
id: items-network
title: Network
seoTitle: "Trace a water, sewer or storm network: valve shut-off and connectivity"
summary: Point a Network item at your pipe, valve and structure layers, then click a pipe to see which valves to close, what is connected, or what is upstream and downstream. Includes a checker for gaps in the data.
category: items/advanced
order: 195
complexity: intermediate
tags:
  - network
  - trace
  - utility
  - valves
  - item-type
related:
  - reference-item-types
  - items-data-collection
  - android-tracing
  - items-data-layer
---

Network items need a GratisGIS release newer than 2.5.0. On an older portal
the item type and the phone tracing are not there.

A **Network** item lets you trace a pipe network on a map. You choose the
layers that hold your pipes, valves and (for sewer and storm) manholes. The
portal works out what is connected and answers questions such as "which valves
do I close to shut off this main?"

It does not change your data. The item only stores which layers to use and any
joins you add by hand.

## Set one up

1. Create a new item and choose **Network**.
2. Choose the kind:
   - **Water: valves shut off the pipes.**
   - **Sewer or storm: water flows downhill.**
3. Choose the **Pipes** layer. It must be a line layer.
4. Optionally choose a **Valves** layer (points). For sewer and storm you can
   also choose **Manholes and structures** (points).
5. Save.

![The setup form with the kind and the pipes, valves and structures layers](/help/items/network-setup.png)

If your layers are called something like "water mains" and "valves", the
setup picks them for you. Check the choices before you save.

**More settings** are optional. They name the field that labels each pipe and
valve in lists, the field that says a valve is already shut (values such as
Closed, Shut, Off or Yes), and a field for pipes drawn against the flow. For a
water network you can also name the diameter and roughness fields, which the
EPANET download uses.

### How pipes are joined

- Pipe ends within half a metre of each other are connected.
- Lines that only cross are not connected.
- In water, a pipe end that touches the side of another pipe joins it, like a
  tee. In sewer and storm, a pipe joins only where a structure sits.
- A valve closes the pipe it sits on, at the spot it sits.

## Trace

![The Network page with the Trace panel next to the map](/help/items/network-trace-panel.png)

Click a pipe on the map. Pick what you want to know:

- **Shut off** lists the **valves to close** and shows the pipe that goes out
  of service, with a count and a length. Valves already marked closed are
  listed apart and are not asked to be closed.
- **Everything connected** highlights every pipe joined to the one you
  clicked.
- **Upstream** and **Downstream** (sewer and storm only) follow the flow.

![A shut-off trace: the pipe that goes out of service and the valves to close](/help/items/network-shut-off.png)

In a shut-off, each valve has a number so a crew can tell them apart. Click a
valve in the list to find it on the map.

**Will not turn.** If a valve is stuck, press **Will not turn** beside it. The
trace runs again and goes past that valve, so you get the next valves out. Press
**Turns after all** to undo it. A stuck valve the shut-off had to go past is
listed so nobody forgets it.

### Warnings

- *Sits at a junction, so check which pipe it closes.* The data does not say
  which pipe the valve belongs to. Check it on site.
- *At the end of a line, but another pipe is a short distance beyond it.* The
  line may continue, so the data may have a gap. The checker shows it.
- **Valves at the end of a line** are valves with nothing beyond them. They are
  listed so you know about them, but they are not asked to be closed.

### Customers

If you also choose a **Customers, meters or service connections** layer
(points), a trace counts the customers whose nearest pipe is in the shut-off,
lists them, and can add up a number column such as demand. **Download CSV**
saves the list. A customer with more than 50 metres between it and the
nearest pipe is not counted, and the trace says how many there are.

Sources, such as tanks and pumps, are not part of a trace, so customers
beyond a shut-off may also lose supply. The trace says so.

## Check the data

Below the trace, the **Connection checker** lists the problems it finds,
biggest first. For example:

- A pipe stops a short distance short of another.
- A pipe ends with nothing connected.
- A valve is not on any pipe.
- A separate group of pipes is not connected to the rest.
- Two pipes touch but are not joined.

![The Connection checker listing problems in the data](/help/items/network-checker.png)

**Show on map** takes you to each one. When two pipes should be joined, press
**Connect them**. That adds a join to the Network item and leaves your pipe
data as it is. **This is fine** hides a warning you do not want to see. Joins you
added are listed, and **Remove** takes one away.

## Download for EPANET

For a water network, **Download EPANET file (.inp)** saves the pipes and where
they join, to open in your own modelling tools. Elevations, demands and a
source are not in your data, so add them there. Pipes with no diameter are
written as 150 mm, and pipes with no roughness as 130, and the file says so.

## Use it in the field apps

In a data collection's settings, choose the network under **Utility network**.
Its map in the Android and iPhone apps then offers **Trace a network** in
the **More** menu. See
[Trace a network on your phone](/help/android/tracing).

## Limits

- Water and sewer or storm networks only.
- Flow direction in sewer and storm comes from how pipes are drawn, so pipes
  drawn the wrong way round give wrong upstream and downstream answers. The
  **field that says a pipe is drawn against the flow** can fix that.
- A big network can take a moment to prepare the first time. The trace says
  so and tries again.
