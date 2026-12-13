use super::{buffer, read_packer, Counts, Packer, Score, Value, INPUT, N, P, RECORD};

struct Rolls {
    packer: Packer,
    total: i32,
    slack: [i32; P],
    free: bool,
    suffix: [i32; N + 1],
    current: Counts,
    best: Counts,
}

impl Rolls {
    unsafe fn read(a: &[f64]) -> Self {
        let packer = read_packer(a);
        let mut suffix = [0; N + 1];
        for k in (0..packer.m).rev() {
            suffix[k] = suffix[k + 1] + packer.stats[k].max;
        }
        Self {
            packer,
            total: a[4] as i32,
            slack: core::array::from_fn(|p| a[117 + p] as i32),
            free: a[3] != 0.,
            suffix,
            current: [0; N],
            best: [0; N],
        }
    }

    fn fits(&self) -> bool {
        if self.free {
            self.packer.fits_with::<true>(&self.current, &self.slack)
        } else {
            self.packer.fits(&self.current)
        }
    }

    fn write(&self, a: &mut [f64]) {
        for k in 0..self.packer.m {
            a[217 + k] = self.best[k] as f64;
        }
    }

    fn set_stat(&self, k: usize, rolls: f64) {
        let stat = &self.packer.stats[k];
        if stat.col >= 0 {
            unsafe {
                *buffer().add(stat.col as usize) = stat.base + rolls * stat.step;
            }
        }
    }
}

struct Enumeration {
    score: Score,
    incumbent: Value,
    found: bool,
    budget: f64,
    lower: Counts,
    upper: Counts,
    first: Rolls,
    four: Option<Rolls>,
    scale_hi: f64,
    scale_lo: f64,
}

impl Enumeration {
    fn evaluate(&mut self) {
        let mut deficit = 0.;
        let total = (self.score)(buffer(), &mut deficit);
        let value = Value { total, deficit };
        if value.better(self.incumbent) {
            self.incumbent = value;
            self.found = true;
            self.first.best = self.first.current;
            if let Some(four) = &mut self.four {
                four.best = four.current;
            }
        }
    }

    // Charge every DFS entry, including rejected leaves. Return true only on overrun.
    fn visit<const FOUR: bool>(&mut self, k: usize, remaining: i32) -> bool {
        self.budget -= 1.;
        if self.budget < 0. {
            return true;
        }
        let rolls = if FOUR {
            self.four.as_ref().unwrap()
        } else {
            &self.first
        };
        if k == rolls.packer.m {
            if remaining == 0 && rolls.fits() {
                if !FOUR {
                    if let Some(four) = &self.four {
                        return self.visit::<true>(0, four.total);
                    }
                }
                self.evaluate();
            }
            return false;
        }
        // The first pass can defer the minimum to 4-star rolls. Only the
        // second pass knows the exact room left under the combined cap.
        let mut lo = 0.max(remaining - rolls.suffix[k + 1]);
        let mut hi = remaining.min(rolls.packer.stats[k].max);
        if FOUR {
            let used = self.first.current[k];
            lo = lo.max(self.lower[k] - used);
            hi = hi.min(self.upper[k] - used);
        } else {
            let later = self
                .four
                .as_ref()
                .map_or(0, |four| four.packer.stats[k].max);
            lo = lo.max(self.lower[k] - later);
        }
        for v in lo..=hi {
            if FOUR {
                self.four.as_mut().unwrap().current[k] = v;
                let scaled =
                    self.first.current[k] as f64 * self.scale_hi + v as f64 * self.scale_lo;
                self.first.set_stat(k, scaled);
            } else {
                self.first.current[k] = v;
                if self.four.is_none() {
                    self.first.set_stat(k, v as f64);
                }
            }
            if self.visit::<FOUR>(k + 1, remaining - v) {
                return true;
            }
        }
        false
    }
}

#[no_mangle]
pub unsafe extern "C" fn non_mono(score: Score) -> bool {
    let a = &mut *(&raw mut INPUT);
    let mut search = Enumeration {
        score,
        incumbent: Value {
            total: a[6],
            deficit: a[7],
        },
        found: false,
        budget: a[5],
        lower: core::array::from_fn(|k| a[97 + k] as i32),
        upper: core::array::from_fn(|k| a[107 + k] as i32),
        first: Rolls::read(a),
        four: (a[2] != 0.).then(|| Rolls::read(&a[RECORD..])),
        scale_hi: a[230],
        scale_lo: a[231],
    };
    let stopped = search.visit::<false>(0, search.first.total);
    if search.found {
        search.first.write(a);
        if let Some(four) = &search.four {
            four.write(&mut a[RECORD..]);
        }
        a[6] = search.incumbent.total;
        a[7] = search.incumbent.deficit;
    }
    a[1] = stopped as u8 as f64;
    search.found
}
