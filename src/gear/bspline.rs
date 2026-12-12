//! Cubic B-spline fitting for tooth flanks: one smooth curve, and so one face, per flank.

/// A clamped planar B-spline: `points.len() + degree + 1` knots.
#[derive(Clone, Debug, PartialEq)]
pub struct BSpline2 {
    pub degree: usize,
    pub points: Vec<[f64; 2]>,
    pub knots: Vec<f64>,
}

impl BSpline2 {
    /// The point at parameter `t` in `[0, 1]` (de Boor).
    pub fn point(&self, t: f64) -> [f64; 2] {
        let p = self.degree;
        let span = self.span(t);
        let mut d = (0..=p)
            .map(|j| self.points[span - p + j])
            .collect::<Vec<_>>();
        for r in 1..=p {
            for j in (r..=p).rev() {
                let i = span - p + j;
                let denom = self.knots[i + p + 1 - r] - self.knots[i];
                let a = if denom > 0.0 {
                    (t - self.knots[i]) / denom
                } else {
                    0.0
                };
                d[j] = [
                    (1.0 - a) * d[j - 1][0] + a * d[j][0],
                    (1.0 - a) * d[j - 1][1] + a * d[j][1],
                ];
            }
        }
        d[p]
    }

    fn span(&self, t: f64) -> usize {
        let n = self.points.len() - 1;
        if t >= self.knots[n + 1] {
            return n;
        }
        (self.degree..=n)
            .rev()
            .find(|&i| self.knots[i] <= t)
            .unwrap_or(self.degree)
    }
}

/// Values of the `degree + 1` basis functions that are nonzero at `t`, and the index of the
/// first.
fn basis(knots: &[f64], degree: usize, count: usize, t: f64) -> (usize, Vec<f64>) {
    let n = count - 1;
    let span = if t >= knots[n + 1] {
        n
    } else {
        (degree..=n)
            .rev()
            .find(|&i| knots[i] <= t)
            .unwrap_or(degree)
    };
    let mut values = vec![0.0; degree + 1];
    let mut left = vec![0.0; degree + 1];
    let mut right = vec![0.0; degree + 1];
    values[0] = 1.0;
    for j in 1..=degree {
        left[j] = t - knots[span + 1 - j];
        right[j] = knots[span + j] - t;
        let mut saved = 0.0;
        for r in 0..j {
            let temp = values[r] / (right[r + 1] + left[j - r]);
            values[r] = saved + right[r + 1] * temp;
            saved = left[j - r] * temp;
        }
        values[j] = saved;
    }
    (span - degree, values)
}

/// A cubic B-spline through the first and last sample that follows the samples within
/// `tolerance`, with as few uniform spans as that takes (at most `max_spans`).
pub fn fit_cubic(
    samples: &[[f64; 2]],
    tolerance: f64,
    max_spans: usize,
) -> Result<BSpline2, String> {
    if samples.len() < 4 {
        return Err("Too few samples to fit a spline.".into());
    }
    // Chord-length parameters.
    let mut params = vec![0.0; samples.len()];
    for i in 1..samples.len() {
        let (a, b) = (samples[i - 1], samples[i]);
        params[i] = params[i - 1] + (b[0] - a[0]).hypot(b[1] - a[1]);
    }
    let total = *params.last().unwrap();
    if total <= 0.0 {
        return Err("The samples do not form a curve.".into());
    }
    params.iter_mut().for_each(|t| *t /= total);

    for spans in 1..=max_spans {
        let mut params = params.clone();
        let mut spline = least_squares(samples, &params, spans)?;
        // Parameter correction: move each sample's parameter to the foot of its perpendicular
        // on the spline and fit again, so the error measured is the distance to the curve.
        for _ in 0..4 {
            for (q, t) in samples.iter().zip(params.iter_mut()).skip(1) {
                *t = closest(&spline, *q, *t);
            }
            *params.last_mut().unwrap() = 1.0;
            spline = least_squares(samples, &params, spans)?;
        }
        let error = samples
            .iter()
            .zip(&params)
            .map(|(q, &t)| {
                let p = spline.point(closest(&spline, *q, t));
                (p[0] - q[0]).hypot(p[1] - q[1])
            })
            .fold(0.0, f64::max);
        if error <= tolerance {
            return Ok(spline);
        }
    }
    Err(format!(
        "The curve needs more than {max_spans} spline spans."
    ))
}

/// Newton steps from `t` toward the parameter of the spline point closest to `q`.
fn closest(spline: &BSpline2, q: [f64; 2], mut t: f64) -> f64 {
    const H: f64 = 1e-6;
    for _ in 0..3 {
        let (a, b) = (
            spline.point((t - H).max(0.0)),
            spline.point((t + H).min(1.0)),
        );
        let dt = (t + H).min(1.0) - (t - H).max(0.0);
        let d = [(b[0] - a[0]) / dt, (b[1] - a[1]) / dt];
        let p = spline.point(t);
        let len2 = d[0] * d[0] + d[1] * d[1];
        if len2 == 0.0 {
            break;
        }
        t = (t + ((q[0] - p[0]) * d[0] + (q[1] - p[1]) * d[1]) / len2).clamp(0.0, 1.0);
    }
    t
}

fn least_squares(samples: &[[f64; 2]], params: &[f64], spans: usize) -> Result<BSpline2, String> {
    const DEGREE: usize = 3;
    let count = spans + DEGREE;
    let mut knots = vec![0.0; DEGREE + 1];
    knots.extend((1..spans).map(|k| k as f64 / spans as f64));
    knots.extend([1.0; DEGREE + 1]);

    let first = samples[0];
    let last = *samples.last().unwrap();
    // The end points are fixed; solve the normal equations for the inner ones.
    let unknowns = count - 2;
    let mut normal = vec![vec![0.0; unknowns]; unknowns];
    let mut rhs = vec![[0.0; 2]; unknowns];
    for (q, &t) in samples.iter().zip(params) {
        let (start, values) = basis(&knots, DEGREE, count, t);
        let mut residual = *q;
        for (k, &value) in values.iter().enumerate() {
            let index = start + k;
            let fixed = if index == 0 {
                Some(first)
            } else if index == count - 1 {
                Some(last)
            } else {
                None
            };
            if let Some(f) = fixed {
                residual[0] -= value * f[0];
                residual[1] -= value * f[1];
            }
        }
        for (a, &va) in values.iter().enumerate() {
            let ia = start + a;
            if ia == 0 || ia == count - 1 {
                continue;
            }
            rhs[ia - 1][0] += va * residual[0];
            rhs[ia - 1][1] += va * residual[1];
            for (b, &vb) in values.iter().enumerate() {
                let ib = start + b;
                if ib == 0 || ib == count - 1 {
                    continue;
                }
                normal[ia - 1][ib - 1] += va * vb;
            }
        }
    }
    let inner = solve(normal, rhs).ok_or("The spline fit is singular.")?;
    let mut points = Vec::with_capacity(count);
    points.push(first);
    points.extend(inner);
    points.push(last);
    Ok(BSpline2 {
        degree: DEGREE,
        points,
        knots,
    })
}

/// Gaussian elimination with partial pivoting for two right-hand sides at once.
fn solve(mut a: Vec<Vec<f64>>, mut b: Vec<[f64; 2]>) -> Option<Vec<[f64; 2]>> {
    let n = b.len();
    for col in 0..n {
        let pivot = (col..n).max_by(|&i, &j| a[i][col].abs().total_cmp(&a[j][col].abs()))?;
        if a[pivot][col].abs() < 1e-14 {
            return None;
        }
        a.swap(col, pivot);
        b.swap(col, pivot);
        for row in col + 1..n {
            let f = a[row][col] / a[col][col];
            if f == 0.0 {
                continue;
            }
            let (top, bottom) = a.split_at_mut(row);
            for (x, y) in bottom[0][col..].iter_mut().zip(&top[col][col..]) {
                *x -= f * y;
            }
            b[row][0] -= f * b[col][0];
            b[row][1] -= f * b[col][1];
        }
    }
    let mut x = vec![[0.0; 2]; n];
    for row in (0..n).rev() {
        let mut sum = b[row];
        for k in row + 1..n {
            sum[0] -= a[row][k] * x[k][0];
            sum[1] -= a[row][k] * x[k][1];
        }
        x[row] = [sum[0] / a[row][row], sum[1] / a[row][row]];
    }
    Some(x)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gear::involute::{ToothForm, tooth_profile};

    #[test]
    fn a_line_is_reproduced_with_one_span() {
        let samples = (0..50)
            .map(|i| [i as f64 / 49.0, 2.0 * i as f64 / 49.0 - 1.0])
            .collect::<Vec<_>>();
        let spline = fit_cubic(&samples, 1e-9, 4).unwrap();
        assert_eq!(spline.points.len(), 4);
        assert_eq!(spline.knots.len(), 8);
    }

    #[test]
    fn spline_ends_on_the_samples() {
        let samples = (0..30)
            .map(|i| [i as f64, (i as f64 / 5.0).sin()])
            .collect::<Vec<_>>();
        let spline = fit_cubic(&samples, 1e-3, 16).unwrap();
        assert_eq!(spline.point(0.0), samples[0]);
        assert_eq!(spline.point(1.0), samples[29]);
    }

    /// The fitted flank stays on the exact involute between the samples too.
    #[test]
    fn involute_flank_fits_within_a_ten_thousandth_of_the_module() {
        for (module, teeth) in [(0.5, 12), (1.0, 20), (2.0, 40), (3.0, 120)] {
            let form = ToothForm::standard(module, teeth);
            let profile = tooth_profile(&form).unwrap();
            let tolerance = 1e-4 * module;
            let spline = fit_cubic(&profile.involute, tolerance / 2.0, 32).unwrap();
            assert!(
                spline.points.len() <= 16,
                "{} control points",
                spline.points.len()
            );
            for k in 0..=2000 {
                let p = spline.point(k as f64 / 2000.0);
                let r = p[0].hypot(p[1]);
                if r < profile.junction || r > profile.circles.tip {
                    continue;
                }
                let deviation = r * (p[1].atan2(p[0]) + form.half_angle(r)).abs();
                assert!(
                    deviation < tolerance,
                    "m {module} z {teeth}: {deviation} at {r}"
                );
            }
            let fillet = fit_cubic(&profile.fillet, tolerance / 2.0, 32).unwrap();
            assert!(
                fillet.points.len() <= 12,
                "{} fillet control points",
                fillet.points.len()
            );
        }
    }
}
