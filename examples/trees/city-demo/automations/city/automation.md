---
displayName: City sketch
triggers:
  - provider: chat
    event: command
    filter:
      command: city
---
Turn a city name into a small illustrated skyline. Match the name to a preset of the city-sketch skill and sketch it; a name with no preset gets no sketch. (The bundled local script is a fixed stand-in for this worker: it always sketches Paris.)
