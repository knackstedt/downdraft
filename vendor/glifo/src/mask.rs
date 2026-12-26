// Copyright 2026 the Vello Authors and the Parley Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! Glyph coverage-mask backends and dispatch (DownDraft patch).
//!
//! A glyph mask is a coverage raster uploaded into the same atlas slots the
//! outline path uses, so compositing (AlphaMask tinting, subpixel-phase cache
//! buckets) is shared regardless of backend. Three backends exist behind
//! cargo features; `DD_TEXT_BACKEND=swash|direct|freetype` selects at
//! runtime, `DD_FREETYPE_TEXT=0` disables masks entirely, `DD_TEXT_BOOST`
//! applies a weight-gated coverage multiplier (light-face stem darkening).
//!
//! - `freetype` — real FreeType (`FT_Render_Glyph`), the historical default
//!   and the only backend that can emit LCD subpixel masks.
//! - `swash` — swash scaler (skrifa hinting, LCD-horizontal target) + zeno
//!   coverage raster.
//! - `direct` — glifo's own skrifa [`crate::glyph::HINTING_OPTIONS`]
//!   (Smooth/Normal target) + zeno coverage raster. Pure Rust and the
//!   smallest dependency footprint.

use alloc::sync::Arc;
use alloc::vec::Vec;
use std::sync::OnceLock;

use skrifa::raw::TableProvider;

use crate::Pixmap;
use crate::atlas::RasterMetrics;
use crate::peniko::FontData;
use crate::peniko::color::PremulRgba8;
use vello_common::pixmap::PixelMetadata;

/// Build a pixmap from already-premultiplied RGBA pixels produced by a mask
/// backend. vello_common 0.3 stores bytes externally plus alpha metadata;
/// mask coverage uses r/g/b <= a (gray masks use r=g=b=a), so the data is
/// already valid premultiplied input.
pub(crate) fn pixmap_from_premul(px: Vec<PremulRgba8>, width: u16, height: u16) -> Pixmap {
    Pixmap::from_parts(
        bytemuck::cast_vec(px),
        width,
        height,
        PixelMetadata::default(),
    )
}

/// A glyph coverage mask produced by a mask backend.
pub(crate) enum FtMask {
    /// Glyph has no ink (space, zero-width marks, etc.) — render nothing.
    Empty,
    /// Coverage mask ready to upload into an atlas slot.
    Mask {
        /// Premultiplied RGBA8 coverage (alpha channel is what AlphaMask uses).
        pixmap: Arc<Pixmap>,
        /// Atlas metrics in the same convention the outline path produces:
        /// `bearing_y` is the (negative) top edge in glyph space.
        metrics: RasterMetrics,
    },
    /// Pair of RGB subpixel masks for LCD compositing:
    /// `mask` has (r,g,b) = subpixel coverage, `inv` has (r,g,b) = 255-coverage.
    /// Both use `a = max(r,g,b)` so blended fills respect coverage.
    Lcd {
        /// `mask.rgb` = per-subpixel coverage.
        mask: Arc<Pixmap>,
        /// `inv.rgb` = 1 - coverage (for the Multiply pass).
        inv: Arc<Pixmap>,
        /// Metrics in whole pixels (the LCD bitmap is 3x wider internally).
        metrics: RasterMetrics,
    },
}

impl core::fmt::Debug for FtMask {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::Empty => f.write_str("FtMask::Empty"),
            Self::Mask { metrics, .. } => f
                .debug_struct("FtMask::Mask")
                .field("metrics", metrics)
                .finish_non_exhaustive(),
            Self::Lcd { metrics, .. } => f
                .debug_struct("FtMask::Lcd")
                .field("metrics", metrics)
                .finish_non_exhaustive(),
        }
    }
}

/// Which mask backend should rasterize grayscale masks.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Backend {
    /// Real FreeType (`FT_Render_Glyph`).
    Freetype,
    /// swash scaler (LCD-horizontal hinting target) + zeno coverage.
    Swash,
    /// glifo's own skrifa hinting (Smooth/Normal) + zeno coverage.
    Direct,
}

static BACKEND: OnceLock<Backend> = OnceLock::new();
static ENABLED: OnceLock<bool> = OnceLock::new();
static LCD_ENABLED: OnceLock<bool> = OnceLock::new();
static BOOST: OnceLock<f32> = OnceLock::new();

/// Backend selection: `DD_TEXT_BACKEND=direct|swash|freetype`, with the
/// legacy `DD_SWASH_TEXT=1` still mapping to [`Backend::Swash`]. When unset,
/// prefers the FreeType backend if compiled in, then `direct`, then `swash`.
pub(crate) fn backend() -> Backend {
    *BACKEND.get_or_init(|| {
        match std::env::var("DD_TEXT_BACKEND").ok().as_deref() {
            Some("direct") => return Backend::Direct,
            Some("swash") => return Backend::Swash,
            Some("ft" | "freetype") => return Backend::Freetype,
            _ => {}
        }
        if matches!(
            std::env::var("DD_SWASH_TEXT").ok().as_deref(),
            Some("1" | "true" | "on")
        ) {
            return Backend::Swash;
        }
        if cfg!(feature = "freetype") {
            Backend::Freetype
        } else if cfg!(feature = "direct") {
            Backend::Direct
        } else {
            Backend::Swash
        }
    })
}

fn backend_available(b: Backend) -> bool {
    match b {
        Backend::Freetype => ft_available(),
        Backend::Swash => cfg!(feature = "swash"),
        Backend::Direct => cfg!(feature = "direct"),
    }
}

#[cfg(feature = "freetype")]
fn ft_available() -> bool {
    crate::ft::available()
}

#[cfg(not(feature = "freetype"))]
fn ft_available() -> bool {
    false
}

/// Whether a mask backend should rasterize hinted fill runs. Master switch:
/// `DD_FREETYPE_TEXT=0` disables the mask path entirely (all backends).
pub(crate) fn enabled() -> bool {
    *ENABLED.get_or_init(|| {
        let on = match std::env::var("DD_FREETYPE_TEXT") {
            Ok(v) => !matches!(v.as_str(), "0" | "false" | "off"),
            Err(_) => true,
        };
        on && backend_available(backend())
    })
}

/// Whether LCD subpixel masks should be produced. Opt-in via `DD_LCD_TEXT=1`,
/// and only ever true when the FreeType backend is compiled and working —
/// the Rust backends can't emit RGB subpixel masks.
///
/// LCD output is only correct when the raster lands unscaled on an
/// RGB-subpixel-ordered panel — any resample, BGR panel, or semi-transparent
/// destination smears it into color fringes, so grayscale masks are the
/// default.
pub(crate) fn lcd_enabled() -> bool {
    enabled()
        && ft_available()
        && *LCD_ENABLED.get_or_init(|| match std::env::var("DD_LCD_TEXT") {
            Ok(v) => matches!(v.as_str(), "1" | "true" | "on"),
            Err(_) => false,
        })
}

/// Rasterize a grayscale coverage mask, dispatching to the selected backend
/// and falling through to FreeType (when compiled) on a Rust-backend failure.
pub(crate) fn rasterize(font: &FontData, glyph_id: u32, ppem: f32, x_phase: f32) -> Option<FtMask> {
    let primary = match backend() {
        Backend::Swash => {
            #[cfg(feature = "swash")]
            {
                crate::sw::rasterize(font, glyph_id, ppem, x_phase)
            }
            #[cfg(not(feature = "swash"))]
            {
                None
            }
        }
        Backend::Direct => {
            #[cfg(feature = "direct")]
            {
                crate::direct::rasterize(font, glyph_id, ppem, x_phase)
            }
            #[cfg(not(feature = "direct"))]
            {
                None
            }
        }
        Backend::Freetype => None,
    };
    if primary.is_some() {
        return primary;
    }
    ft_rasterize(font, glyph_id, ppem, x_phase)
}

#[cfg(feature = "freetype")]
fn ft_rasterize(font: &FontData, glyph_id: u32, ppem: f32, x_phase: f32) -> Option<FtMask> {
    crate::ft::rasterize(font, glyph_id, ppem, x_phase)
}

#[cfg(not(feature = "freetype"))]
fn ft_rasterize(font: &FontData, glyph_id: u32, ppem: f32, x_phase: f32) -> Option<FtMask> {
    let _ = (font, glyph_id, ppem, x_phase);
    None
}

/// Rasterize an LCD subpixel mask pair. FreeType-only — returns `None` when
/// the feature is off or `lcd_enabled` is false (callers gate on it anyway).
pub(crate) fn rasterize_lcd(
    font: &FontData,
    glyph_id: u32,
    ppem: f32,
    x_phase: f32,
) -> Option<FtMask> {
    #[cfg(feature = "freetype")]
    {
        crate::ft::rasterize_lcd(font, glyph_id, ppem, x_phase)
    }
    #[cfg(not(feature = "freetype"))]
    {
        let _ = (font, glyph_id, ppem, x_phase);
        None
    }
}

/// Maximum coverage multiplier (`DD_TEXT_BOOST`, default 1.0) — stem
/// darkening strength for light/thin faces. The effective per-font value
/// comes from [`font_boost`], which gates on the OS/2 weight class.
pub(crate) fn coverage_boost() -> f32 {
    *BOOST.get_or_init(|| {
        std::env::var("DD_TEXT_BOOST")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(1.0)
    })
}

/// Apply a coverage multiplier to a coverage byte.
pub(crate) fn apply_boost(v: u8, b: f32) -> u8 {
    if b == 1.0 {
        v
    } else {
        (v as f32 * b).min(255.0) as u8
    }
}

/// Effective coverage boost for `font`, gated on the OS/2 weight class so
/// only thin/light faces are darkened: full `DD_TEXT_BOOST` at ≤300 (Light),
/// fading linearly to none at ≥350 — Regular (400) and up are untouched.
/// Fonts without a readable OS/2 get no boost.
pub(crate) fn font_boost(font: &FontData) -> f32 {
    let max_boost = coverage_boost();
    if max_boost == 1.0 {
        return 1.0;
    }
    let bytes: &[u8] = font.data.as_ref();
    let Ok(font_ref) = skrifa::FontRef::from_index(bytes, font.index) else {
        return 1.0;
    };
    let Ok(os2) = font_ref.os2() else {
        return 1.0;
    };
    let t = ((350.0 - os2.us_weight_class() as f32) / 50.0).clamp(0.0, 1.0);
    1.0 + (max_boost - 1.0) * t
}
