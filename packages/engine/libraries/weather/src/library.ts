// ============================================================================
// WeatherLib — declarative engine library descriptor for @downdraft/engine/libraries/weather
//
// Dynamic weather simulation with rare events, rain collectors, wind, and
// visibility. WeatherSystem depends on a BiomeProvider interface (app-supplied)
// to drive biome-aware weather transitions.
//
// Apps declare `libraries: [WeatherLib]` (or
// `[[WeatherLib, { weatherIntensityMul: 1.5 }]]` to override config) in their
// AppModule. The host creates the WeatherSystem (sim-side) during sim worker
// init and exposes it via the WeatherTok token.
//
// Apps that need full control can still import WeatherSystem directly
// (escape hatch). Note: a BiomeProvider must be provided to the constructor —
// apps supply it via the config or inject it from another library/plugin.
// ============================================================================

import { resourceToken, type EngineLibrary } from "@downdraft/engine";
import { WeatherSystem } from "./weather-system";
import { DEFAULT_WEATHER_CONFIG, type BiomeProvider, type WeatherConfig } from "./types";

// ── Config ──

export interface WeatherLibConfig {
  /** App-supplied biome provider (required for biome-aware transitions). */
  biomeProvider: BiomeProvider;
  /** Multiplier for weather intensity (0 = calm, 1 = normal, >1 = extreme). Default: 1. */
  weatherIntensityMul?: number;
  /** Partial weather config overrides (merged with DEFAULT_WEATHER_CONFIG). */
  weatherConfig?: Partial<WeatherConfig>;
  /** Random source for weather transitions. Pass the sim tick RNG in deterministic apps. */
  rng?: () => number;
}

// ── Typed tokens (DI) ──

/** Token for the sim-side WeatherSystem. Inject in sim systems. */
export const WeatherTok = resourceToken<WeatherSystem>("weather:system");

// ── Descriptor ──

export const WeatherLib: EngineLibrary<WeatherLibConfig> = {
  name: "weather",
  version: "1.0.0",

  provides: [WeatherTok],

  sim: {
    create(config, ctx) {
      const weather = new WeatherSystem(
        config.biomeProvider,
        config.weatherIntensityMul ?? 1.0,
        config.weatherConfig,
        config.rng ?? ctx.rng,
      );
      ctx.provide(WeatherTok, weather);
      return weather;
    },
    dispose(_weather) {
      // WeatherSystem holds no GPU resources or external handles — it is
      // pure simulation state (weather type, wind, visibility, rain
      // collectors). No explicit destroy/cleanup method is needed.
    },
    // tick is app-specific (calls weather.tick(dt, timeOfDay) each sim
    // step) — apps wire this via onReady or a sim tick system.
  },

  tickPhase: "pre-physics",

  defaultConfig: {
    biomeProvider: undefined as unknown as BiomeProvider,
    weatherIntensityMul: 1.0,
    weatherConfig: DEFAULT_WEATHER_CONFIG,
  },
};
