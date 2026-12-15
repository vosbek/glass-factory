---
name: city-sketch
description: Sketch an illustrative skyline from a city preset.
---
## Choose the scene

A worker matches the requested name to a record in `cities.json`, keyed by a short id. Each record has the city's name, its river, an accent colour and rows of building heights from left to right. A zero leaves a garden. The river runs between the two banks. A worker that finds no record for the name draws nothing.

## Draw the blocks

Project the grid at an angle. Give each building a sunlit wall, a shaded wall and a roof. Highlight the tallest tower with the city's accent colour.

## In this demo

The bundled local script is a fixed stand-in for a worker: it looks nothing up, and every run sketches the Paris preset, whatever name was asked. Its sketch call records the preset with `scripted: true` and a note that says so, and the surface draws from that recorded event alone, labelled not spec semantics.
