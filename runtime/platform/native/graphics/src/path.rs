// The path of a context or of a Path2D, built by the path methods of Canvas 2D.

use crate::prelude::*;
use tiny_skia::{PathBuilder, Transform};

/// A 2D affine matrix [a, b, c, d, e, f] with doubles, as script gives it:
/// x' = a x + c y + e, y' = b x + d y + f.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Matrix(pub [f64; 6]);

impl Matrix {
    pub const IDENTITY: Matrix = Matrix([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);

    pub fn map(&self, x: f64, y: f64) -> (f64, f64) {
        let m = &self.0;
        (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5])
    }

    /// `self` after `first`: `first` is applied to a point first.
    pub fn after(&self, first: &Matrix) -> Matrix {
        let (a, b) = (&self.0, &first.0);
        Matrix([
            a[0] * b[0] + a[2] * b[1],
            a[1] * b[0] + a[3] * b[1],
            a[0] * b[2] + a[2] * b[3],
            a[1] * b[2] + a[3] * b[3],
            a[0] * b[4] + a[2] * b[5] + a[4],
            a[1] * b[4] + a[3] * b[5] + a[5],
        ])
    }

    pub fn inverted(&self) -> Option<Matrix> {
        let m = &self.0;
        let det = m[0] * m[3] - m[1] * m[2];
        if det == 0.0 || !det.is_finite() {
            return None;
        }
        Some(Matrix([
            m[3] / det,
            -m[1] / det,
            -m[2] / det,
            m[0] / det,
            (m[2] * m[5] - m[3] * m[4]) / det,
            (m[1] * m[4] - m[0] * m[5]) / det,
        ]))
    }

    pub fn to_skia(&self) -> Transform {
        let m = &self.0;
        Transform::from_row(m[0] as f32, m[1] as f32, m[2] as f32, m[3] as f32, m[4] as f32, m[5] as f32)
    }
}

#[derive(Clone, Copy, Debug)]
enum Segment {
    Move(f64, f64),
    Line(f64, f64),
    Quad(f64, f64, f64, f64),
    Cubic(f64, f64, f64, f64, f64, f64),
    Close,
}

/// The numbers js/29-canvas.js gives the path methods.
pub const OP_MOVE_TO: i32 = 0;
pub const OP_LINE_TO: i32 = 1;
pub const OP_QUAD_TO: i32 = 2;
pub const OP_CUBIC_TO: i32 = 3;
pub const OP_CLOSE: i32 = 4;
pub const OP_RECT: i32 = 5;
pub const OP_ARC: i32 = 6;
pub const OP_ELLIPSE: i32 = 7;

/// Segments in doubles; they become a tiny-skia path (floats) when drawn.
/// After `Close` the next segment starts a subpath at the point the closed
/// one began with, as Canvas says; tiny-skia's builder does the same.
#[derive(Clone, Default, Debug)]
pub struct CanvasPath {
    segments: Vec<Segment>,
}

impl CanvasPath {
    pub fn is_empty(&self) -> bool {
        self.segments.is_empty()
    }

    /// Applies one path call.  `t` maps the arguments to the path's
    /// coordinates: the context's transform for its current path, identity
    /// for a Path2D.  False when the call must throw an IndexSizeError (a
    /// negative radius).  A call with an argument that is not finite does
    /// nothing.
    pub fn op(&mut self, t: &Matrix, op: i32, a: &[f64; 8]) -> bool {
        let finite = |count: usize| a[..count].iter().all(|v| v.is_finite());
        let point = |i: usize| t.map(a[i], a[i + 1]);
        match op {
            OP_MOVE_TO if finite(2) => {
                let (x, y) = point(0);
                self.segments.push(Segment::Move(x, y));
            }
            OP_LINE_TO if finite(2) => {
                let (x, y) = point(0);
                // Without a subpath a line only starts one.
                self.segments.push(if self.is_empty() { Segment::Move(x, y) } else { Segment::Line(x, y) });
            }
            OP_QUAD_TO if finite(4) => {
                let ((cx, cy), (x, y)) = (point(0), point(2));
                if self.is_empty() {
                    self.segments.push(Segment::Move(cx, cy));
                }
                self.segments.push(Segment::Quad(cx, cy, x, y));
            }
            OP_CUBIC_TO if finite(6) => {
                let ((c1x, c1y), (c2x, c2y), (x, y)) = (point(0), point(2), point(4));
                if self.is_empty() {
                    self.segments.push(Segment::Move(c1x, c1y));
                }
                self.segments.push(Segment::Cubic(c1x, c1y, c2x, c2y, x, y));
            }
            OP_CLOSE if !self.is_empty() => self.segments.push(Segment::Close),
            OP_RECT if finite(4) => {
                let (x, y, w, h) = (a[0], a[1], a[2], a[3]);
                let corners = [t.map(x, y), t.map(x + w, y), t.map(x + w, y + h), t.map(x, y + h)];
                self.segments.push(Segment::Move(corners[0].0, corners[0].1));
                for corner in &corners[1..] {
                    self.segments.push(Segment::Line(corner.0, corner.1));
                }
                // The next call starts at the rectangle's first corner.
                self.segments.push(Segment::Close);
            }
            OP_ARC | OP_ELLIPSE => {
                // arc(x, y, r, start, end, ccw); ellipse(x, y, rx, ry, rotation, start, end, ccw)
                let (x, y, rx, ry, rotation, from, to, ccw) = if op == OP_ARC {
                    if !finite(5) {
                        return true;
                    }
                    (a[0], a[1], a[2], a[2], 0.0, a[3], a[4], a[5] != 0.0)
                } else {
                    if !finite(7) {
                        return true;
                    }
                    (a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7] != 0.0)
                };
                if rx < 0.0 || ry < 0.0 {
                    return false;
                }
                let turn = core::f64::consts::TAU;
                let sweep = if !ccw {
                    if to - from >= turn { turn } else { (to - from).rem_euclid(turn) }
                } else if from - to >= turn {
                    -turn
                } else {
                    -(from - to).rem_euclid(turn)
                };
                // The unit circle to the ellipse, then to the path's coordinates.
                let (sin, cos) = rotation.sin_cos();
                let place = t.after(&Matrix([cos * rx, sin * rx, -sin * ry, cos * ry, x, y]));
                self.arc(&place, from, sweep);
            }
            _ => {}
        }
        true
    }

    /// An arc of the unit circle from the angle `from` over `sweep`, mapped by
    /// `place`.  It continues the current subpath with a line, or starts one.
    fn arc(&mut self, place: &Matrix, from: f64, sweep: f64) {
        let (x, y) = place.map(from.cos(), from.sin());
        self.segments.push(if self.is_empty() { Segment::Move(x, y) } else { Segment::Line(x, y) });
        // Cubic curves of at most a quarter turn each: the error is below
        // 0.03% of the radius.
        let pieces = (sweep.abs() / core::f64::consts::FRAC_PI_2 - 1e-9).ceil().max(0.0) as usize;
        if pieces == 0 {
            return;
        }
        let step = sweep / pieces as f64;
        let handle = 4.0 / 3.0 * (step / 4.0).tan();
        for i in 0..pieces {
            let (a0, a1) = (from + step * i as f64, from + step * (i + 1) as f64);
            let (s0, c0) = a0.sin_cos();
            let (s1, c1) = a1.sin_cos();
            let (c1x, c1y) = place.map(c0 - handle * s0, s0 + handle * c0);
            let (c2x, c2y) = place.map(c1 + handle * s1, s1 - handle * c1);
            let (x, y) = place.map(c1, s1);
            self.segments.push(Segment::Cubic(c1x, c1y, c2x, c2y, x, y));
        }
    }

    /// Appends `other`, mapped by `transform`.
    pub fn add(&mut self, other: &CanvasPath, transform: &Matrix) {
        self.segments.extend(other.segments.iter().map(|segment| map_segment(segment, transform)));
    }

    /// The path for tiny-skia, mapped by `transform`.  None when there is
    /// nothing to draw.
    pub fn to_skia(&self, transform: &Matrix) -> Option<tiny_skia::Path> {
        let mut builder = PathBuilder::new();
        for segment in &self.segments {
            match map_segment(segment, transform) {
                Segment::Move(x, y) => builder.move_to(x as f32, y as f32),
                Segment::Line(x, y) => builder.line_to(x as f32, y as f32),
                Segment::Quad(cx, cy, x, y) => builder.quad_to(cx as f32, cy as f32, x as f32, y as f32),
                Segment::Cubic(c1x, c1y, c2x, c2y, x, y) => {
                    builder.cubic_to(c1x as f32, c1y as f32, c2x as f32, c2y as f32, x as f32, y as f32)
                }
                Segment::Close => builder.close(),
            }
        }
        builder.finish()
    }

    /// The path to stroke, mapped by `transform`.  Canvas says how a path is
    /// traced: segments of length zero are taken out first, and then the
    /// subpaths that have no segment left.  So `moveTo(p); lineTo(p)` draws
    /// nothing, also with round or square caps.  tiny-skia alone would draw
    /// the caps there (a dot), as Skia does.
    pub fn to_skia_stroke(&self, transform: &Matrix) -> Option<tiny_skia::Path> {
        let mut builder = PathBuilder::new();
        // Where the subpath began, where the pen is, and whether the
        // subpath has a segment in `builder` yet (its start is written with
        // the first one).
        let (mut start, mut pen, mut drawn) = ((0.0, 0.0), (0.0, 0.0), false);
        let begin = |builder: &mut PathBuilder, drawn: &mut bool, start: (f64, f64)| {
            if !*drawn {
                builder.move_to(start.0 as f32, start.1 as f32);
                *drawn = true;
            }
        };
        for segment in &self.segments {
            match map_segment(segment, transform) {
                Segment::Move(x, y) => {
                    (start, pen, drawn) = ((x, y), (x, y), false);
                }
                Segment::Line(x, y) => {
                    if (x, y) != pen {
                        begin(&mut builder, &mut drawn, start);
                        builder.line_to(x as f32, y as f32);
                        pen = (x, y);
                    }
                }
                Segment::Quad(cx, cy, x, y) => {
                    if (cx, cy) != pen || (x, y) != pen {
                        begin(&mut builder, &mut drawn, start);
                        builder.quad_to(cx as f32, cy as f32, x as f32, y as f32);
                        pen = (x, y);
                    }
                }
                Segment::Cubic(c1x, c1y, c2x, c2y, x, y) => {
                    if (c1x, c1y) != pen || (c2x, c2y) != pen || (x, y) != pen {
                        begin(&mut builder, &mut drawn, start);
                        builder.cubic_to(c1x as f32, c1y as f32, c2x as f32, c2y as f32, x as f32, y as f32);
                        pen = (x, y);
                    }
                }
                Segment::Close => {
                    // Closing adds the line back to the start; a subpath
                    // that is one point has none.
                    if drawn {
                        builder.close();
                    }
                    // What follows starts a subpath at the same point.
                    (pen, drawn) = (start, false);
                }
            }
        }
        builder.finish()
    }
}

fn map_segment(segment: &Segment, t: &Matrix) -> Segment {
    match *segment {
        Segment::Move(x, y) => {
            let (x, y) = t.map(x, y);
            Segment::Move(x, y)
        }
        Segment::Line(x, y) => {
            let (x, y) = t.map(x, y);
            Segment::Line(x, y)
        }
        Segment::Quad(cx, cy, x, y) => {
            let ((cx, cy), (x, y)) = (t.map(cx, cy), t.map(x, y));
            Segment::Quad(cx, cy, x, y)
        }
        Segment::Cubic(c1x, c1y, c2x, c2y, x, y) => {
            let ((c1x, c1y), (c2x, c2y), (x, y)) = (t.map(c1x, c1y), t.map(c2x, c2y), t.map(x, y));
            Segment::Cubic(c1x, c1y, c2x, c2y, x, y)
        }
        Segment::Close => Segment::Close,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(ops: &[(i32, [f64; 8])]) -> CanvasPath {
        let mut path = CanvasPath::default();
        for (op, a) in ops {
            assert!(path.op(&Matrix::IDENTITY, *op, a));
        }
        path
    }

    fn at(x: f64, y: f64) -> [f64; 8] {
        [x, y, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    }

    #[test]
    fn stroking_drops_segments_of_length_zero() {
        // A point, a point with a line to itself, a point that is closed.
        let dots = path(&[(OP_MOVE_TO, at(1.0, 1.0)), (OP_MOVE_TO, at(2.0, 2.0)), (OP_LINE_TO, at(2.0, 2.0)), (OP_MOVE_TO, at(3.0, 3.0)), (OP_CLOSE, at(0.0, 0.0))]);
        assert!(dots.to_skia_stroke(&Matrix::IDENTITY).is_none());
        // The fill path keeps what it was given.
        assert!(dots.to_skia(&Matrix::IDENTITY).is_some());

        // A real line stays, without the zero-length one after it; closing it stays too.
        let line = path(&[(OP_MOVE_TO, at(1.0, 1.0)), (OP_LINE_TO, at(5.0, 1.0)), (OP_LINE_TO, at(5.0, 1.0)), (OP_CLOSE, at(0.0, 0.0))]);
        let stroked = line.to_skia_stroke(&Matrix::IDENTITY).unwrap();
        assert_eq!(stroked.points().len(), 2);
        assert_eq!(stroked.verbs().len(), 3, "move, line, close");

        // After closePath the next line starts at the first point of the closed subpath.
        let after = path(&[(OP_MOVE_TO, at(1.0, 1.0)), (OP_LINE_TO, at(5.0, 1.0)), (OP_CLOSE, at(0.0, 0.0)), (OP_LINE_TO, at(1.0, 9.0))]);
        let stroked = after.to_skia_stroke(&Matrix::IDENTITY).unwrap();
        let points: Vec<(f32, f32)> = stroked.points().iter().map(|p| (p.x, p.y)).collect();
        assert_eq!(points, [(1.0, 1.0), (5.0, 1.0), (1.0, 1.0), (1.0, 9.0)]);
    }
}
