// Copyright 2026 the Vello Authors and the Parley Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! swash-backed glyph mask rasterization (DownDraft patch).
//!
//! Pure-Rust alternative to [`crate::ft`]: swash's scaler produces the hinted
//! outline (skrifa hinting underneath) and zeno rasterizes it to an Alpha
//! coverage mask — the same engine cosmic-text uses for `ft_shim`/canvas2d
//! text, so both text systems rasterize through one backend. Masks land in
//! the same atlas slots the FreeType and outline paths use.
//!
//! Selected at runtime with `DD_SWASH_TEXT=1` (FreeType stays the default).
//! Two asymmetries vs the FreeType backend:
//!
//! - swash pins its hinting target to LCD-horizontal subpixel layout, so
//!   hinted X stems are positioned fractionally (≈ FT "light" horizontal
//!   hinting). Rendered to grayscale coverage that's visually softer than
//!   the FreeType NORMAL target — it's a constant inside swash and can't be
//!   changed without vendoring it.
//! - swash can't emit RGB subpixel masks, so `DD_LCD_TEXT=1` keeps routing
//!   to FreeType.

use alloc::sync::Arc;
use alloc::vec::Vec;
use std::sync::{Mutex, OnceLock};

use swash::scale::{Render, ScaleContext, Source};
use swash::zeno::Vector;

use crate::Pixmap;
use crate::atlas::RasterMetrics;
use crate::mask::FtMask;
use crate::peniko::FontData;
use crate::peniko::color::PremulRgba8;

static CONTEXT: OnceLock<Mutex<ScaleContext>> = OnceLock::new();

/// Rasterize a grayscale coverage mask via swash + zeno.
///
/// Same contract as [`crate::ft::rasterize`]: `x_phase` is the fractional
/// horizontal offset in pixels, `ppem` the target size, and the returned
/// [`RasterMetrics`] follow the shared bearing convention.
pub(crate) fn rasterize(font: &FontData, glyph_id: u32, ppem: f32, x_phase: f32) -> Option<FtMask> {
    if !(0.5..=4096.0).contains(&ppem) || glyph_id > u16::MAX as u32 {
        return None;
    }
    let bytes: &[u8] = font.data.as_ref();
    let font_ref = swash::FontRef::from_index(bytes, font.index as usize)?;
    // ScaleContext holds the font/hint caches swash's Scaler borrows — one
    // shared context behind a mutex mirrors ft.rs's FACES serialization.
    let ctx = CONTEXT.get_or_init(|| Mutex::new(ScaleContext::new()));
    let mut guard = ctx.lock().ok()?;
    // Stable font id so swash's FontCache/HintingCache actually hit — the
    // default (no id) rebuilds the scaler proxy and hinting instance per call.
    let mut scaler = guard
        .builder_with_id(font_ref, [font.data.id(), font.index as u64])
        .size(ppem)
        .hint(true)
        .build();
    // Source::Outline only — bitmap strikes and COLR are handled by the
    // upstream cascade (mirrors the FT path's FT_LOAD_NO_BITMAP). Fresh
    // `render()` (not a reused `Image`): zeno only writes covered spans, so
    // a recycled buffer would leak stale ink from previous glyphs.
    let mut render = Render::new(&[Source::Outline]);
    render.offset(Vector::new(x_phase, 0.0));
    let image = render.render(&mut scaler, u16::try_from(glyph_id).ok()?)?;
    let p = image.placement;
    if p.width == 0 || p.height == 0 {
        return Some(FtMask::Empty);
    }
    let (w, h) = (u16::try_from(p.width).ok()?, u16::try_from(p.height).ok()?);
    // Format::Alpha ⇒ one coverage byte per pixel, row-major top-down.
    let boost = crate::mask::font_boost(font);
    let px: Vec<PremulRgba8> = image
        .data
        .iter()
        .take(w as usize * h as usize)
        .map(|&v| {
            let v = crate::mask::apply_boost(v, boost);
            PremulRgba8 {
                r: v,
                g: v,
                b: v,
                a: v,
            }
        })
        .collect();
    let pixmap = Arc::new(Pixmap::from_parts(px, w, h));

    Some(FtMask::Mask {
        pixmap,
        metrics: RasterMetrics {
            width: w,
            height: h,
            bearing_x: i16::try_from(p.left).ok()?,
            bearing_y: i16::try_from(-p.top).ok()?,
        },
    })
}

#[cfg(all(test, feature = "freetype", feature = "direct"))]
mod tests {
    use super::*;
    use crate::peniko::Blob;
    use std::eprintln;

    fn inter() -> Option<FontData> {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/devtools/src/assets/fonts/Inter-Regular.ttf"
        );
        let data = std::fs::read(path).ok()?;
        Some(FontData::new(Blob::new(Arc::new(data)), 0))
    }

    fn glyph_id(font: &FontData, ch: char) -> u32 {
        let bytes: &[u8] = font.data.as_ref();
        let font_ref = swash::FontRef::from_index(bytes, font.index as usize).unwrap();
        font_ref.charmap().map(ch).into()
    }

    /// Side-by-side sanity check of the two mask backends on a hinted
    /// glyph: same character, same size/phase — bearings should agree to
    /// within a pixel and both masks should carry ink.
    #[test]
    fn swash_mask_matches_freetype_envelope() {
        let Some(font) = inter() else {
            eprintln!("Inter-Regular.ttf fixture missing — skipping");
            return;
        };
        for (ch, size) in [('H', 16.0), ('e', 12.0), ('g', 14.0), ('W', 20.0)] {
            let gid = glyph_id(&font, ch);
            for phase in [0.0, 0.25, 0.5] {
                let ft_mask = crate::ft::rasterize(&font, gid, size, phase);
                let sw_mask = rasterize(&font, gid, size, phase);
                let dm = crate::direct::rasterize(&font, gid, size, phase);
                if let Some(FtMask::Mask { metrics: dmm, .. }) = &dm {
                    eprintln!(
                        "  direct: {}x{} ({},{})",
                        dmm.width, dmm.height, dmm.bearing_x, dmm.bearing_y
                    );
                } else {
                    eprintln!("  direct: {dm:?}");
                }
                let Some(FtMask::Mask {
                    metrics: fm,
                    pixmap: fp,
                }) = ft_mask
                else {
                    panic!("freetype backend failed on {ch:?}@{size} phase {phase}: {ft_mask:?}");
                };
                let Some(FtMask::Mask {
                    metrics: sm,
                    pixmap: sp,
                }) = sw_mask
                else {
                    panic!("swash backend failed on {ch:?}@{size} phase {phase}: {sw_mask:?}");
                };
                let ft_ink: u32 = fp.data().iter().map(|p| p.a as u32).sum();
                let sw_ink: u32 = sp.data().iter().map(|p| p.a as u32).sum();
                eprintln!(
                    "{ch:?}@{size} phase {phase}: ft {}x{} ({},{}) ink={ft_ink}  sw {}x{} ({},{}) ink={sw_ink}",
                    fm.width,
                    fm.height,
                    fm.bearing_x,
                    fm.bearing_y,
                    sm.width,
                    sm.height,
                    sm.bearing_x,
                    sm.bearing_y,
                );
                assert!(fp.data().iter().any(|p| p.a > 0), "ft mask has no ink");
                assert!(sp.data().iter().any(|p| p.a > 0), "sw mask has no ink");
                assert!((fm.bearing_y - sm.bearing_y).abs() <= 1, "bearing_y drift");
                assert!(
                    (fm.height as i32 - sm.height as i32).abs() <= 1,
                    "height drift"
                );
            }
        }
    }

    /// Rough timing comparison: rasterize a realistic string through both
    /// backends. Only meaningful on atlas misses (first render of each
    /// font/glyph/size/phase) — cache hits bypass rasterization entirely.
    /// Run: `cargo test --features swash bench_backends -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn bench_backends() {
        use std::time::Instant;
        let Some(font) = inter() else { return };
        let text = "The quick brown fox jumps over the lazy dog 0123456789";
        let gids: Vec<u32> = text.chars().map(|c| glyph_id(&font, c)).collect();
        for rounds in [1usize, 50] {
            for (name, f) in [
                (
                    "ft",
                    crate::ft::rasterize as fn(&FontData, u32, f32, f32) -> Option<FtMask>,
                ),
                (
                    "sw",
                    rasterize as fn(&FontData, u32, f32, f32) -> Option<FtMask>,
                ),
            ] {
                let t = Instant::now();
                let mut ink = 0u64;
                for _ in 0..rounds {
                    for &gid in &gids {
                        if let Some(FtMask::Mask { pixmap, .. }) = f(&font, gid, 14.0, 0.25) {
                            ink += pixmap.data().iter().map(|p| p.a as u64).sum::<u64>();
                        }
                    }
                }
                let per_glyph = t.elapsed().as_secs_f64() * 1e6 / (rounds * gids.len()) as f64;
                eprintln!("{name} x{rounds}: {per_glyph:.2}µs/glyph (ink={ink})");
            }
        }

        // Breakdown: swash scaler-build cost vs render cost.
        let bytes: &[u8] = font.data.as_ref();
        let font_ref = swash::FontRef::from_index(bytes, 0).unwrap();
        let ctx = CONTEXT.get_or_init(|| Mutex::new(ScaleContext::new()));
        let t = Instant::now();
        for _ in 0..1000 {
            let mut guard = ctx.lock().unwrap();
            let mut scaler = guard
                .builder_with_id(font_ref, [font.data.id(), 0])
                .size(14.0)
                .hint(true)
                .build();
            std::hint::black_box(&mut scaler);
        }
        eprintln!(
            "sw scaler-build (warm caches): {:.2}µs",
            t.elapsed().as_secs_f64() * 1e6 / 1000.0
        );
        let t = Instant::now();
        for _ in 0..1000 {
            let mut guard = ctx.lock().unwrap();
            let mut scaler = guard
                .builder_with_id(font_ref, [font.data.id(), 0])
                .size(14.0)
                .hint(true)
                .build();
            let mut render = Render::new(&[Source::Outline]);
            render.offset(Vector::new(0.25, 0.0));
            std::hint::black_box(render.render(&mut scaler, gids[7] as u16));
        }
        eprintln!(
            "sw build+render 'H': {:.2}µs",
            t.elapsed().as_secs_f64() * 1e6 / 1000.0
        );
    }

    #[test]
    #[ignore]
    fn zeno_orientation_probe() {
        use swash::zeno::{Command, Mask, Origin, Point};
        // 'H'-ish box from y=0 to y=12 (y-up), x=1..11 — expect placement
        // 10x12, left=1, top=12 (top bearing convention).
        let mk = |flip: bool| -> Vec<Command> {
            let y = |v: f32| if flip { -v } else { v };
            Vec::from([
                Command::MoveTo(Point::new(1.0, y(0.0))),
                Command::LineTo(Point::new(11.0, y(0.0))),
                Command::LineTo(Point::new(11.0, y(12.0))),
                Command::LineTo(Point::new(1.0, y(12.0))),
                Command::Close,
            ])
        };
        for (flip, origin, label) in [
            (false, Origin::BottomLeft, "y-up + BottomLeft"),
            (true, Origin::BottomLeft, "y-down + BottomLeft"),
            (true, Origin::TopLeft, "y-down + TopLeft"),
            (false, Origin::TopLeft, "y-up + TopLeft"),
        ] {
            let cmds = mk(flip);
            let mut m = Mask::new(&cmds[..]);
            m.format(swash::zeno::Format::Alpha).origin(origin);
            let (_buf, p) = m.render();
            eprintln!(
                "{label}: {}x{} left={} top={}",
                p.width, p.height, p.left, p.top
            );
        }
    }

    /// String coverage: no panics/failures across a mixed string.
    #[test]
    fn swash_rasterizes_ascii() {
        let Some(font) = inter() else { return };
        for ch in ' '..='~' {
            let gid = glyph_id(&font, ch);
            rasterize(&font, gid, 14.0, 0.0).unwrap_or_else(|| panic!("swash failed on {ch:?}"));
        }
    }
}
