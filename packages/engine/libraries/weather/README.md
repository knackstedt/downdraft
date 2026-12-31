# `@downdraft/engine/libraries/weather`

Weather state simulation — fronts, precipitation, and environmental conditions as sim-side state.

`WeatherSystem` accepts an optional RNG function as its final constructor argument (also `WeatherLibConfig.rng`). Pass the sim tick RNG in deterministic games; when omitted it falls back to `Math.random()` for compatibility.

## Install

```sh
bun add @downdraft/engine/libraries/weather
```

## Key exports

- `DEFAULT_WEATHER_CONFIG`
- `WeatherBlend`
- `WeatherLib`
- `WeatherSystem`
- `WeatherTok`
- `WeatherType`

See the [Downdraft engine repository](https://github.com/knackstedt/downdraft) for architecture docs and examples.
