//! Piece-by-piece search for settled random rolls. Stream candidates in the
//! same order as solveSpillTierExact, since the budget can cut through a slot.
use super::{buffer, Bounds, Counts, Score, Value, INPUT, N, P};

type Rolls = [f64; N];
type Layout = [Counts; P];

#[derive(Clone, Copy)]
struct Piece {
    eligible: u32,
    read: u32,
    held: u32,
    min: usize,
    max: usize,
    rolls: i32,
    upgrades: i32,
    scale: f64,
    slot: usize,
}

// Ascending substat indices, as in PieceSpec.eligible.
fn indices(mut mask: u32) -> impl Iterator<Item = usize> {
    core::iter::from_fn(move || {
        if mask == 0 {
            return None;
        }
        let j = mask.trailing_zeros();
        mask &= mask - 1;
        Some(j as usize)
    })
}

impl Piece {
    // Equivalent to pieceRolls(..., true) before adding wanted upgrades.
    // All compositions of the same lines have identical random rolls.
    fn settled(&self, lines: u32, n: usize) -> Rolls {
        let mut rolls = [0.; N];
        let random = 4 - n;
        let ups = (self.upgrades - (self.rolls - n as i32)) as usize;
        if random == 0 {
            for j in indices(lines) {
                rolls[j] = 1. + ups as f64 / 4.;
            }
            return rolls;
        }
        for j in indices(lines) {
            rolls[j] = 1.;
        }
        let remaining = self.eligible & !lines;
        let unread = remaining & !self.read;
        let count = unread.count_ones() as usize;
        if count >= random {
            // Rotate actual unread lines and their extra upgrades by slot.
            let start = self.slot * random % count;
            for (i, j) in indices(unread).enumerate() {
                let t = (i + count - start) % count;
                if t < random {
                    let extra = (t + self.slot) % random < ups % random;
                    rolls[j] = (1 + ups / random + extra as usize) as f64;
                }
            }
        } else {
            let per = 1. + ups as f64 / random as f64;
            for j in indices(unread) {
                rolls[j] = per;
            }
            // Only spill onto held stats when all other read stats are taken.
            let read = remaining & self.read;
            let free = read & !self.held;
            let recipients = if free != 0 { free } else { read };
            for j in indices(recipients) {
                rolls[j] = (random - count) as f64 / recipients.count_ones() as f64 * per;
            }
        }
        rolls
    }

    // Preserve the JS bound even for limited stats, which can take an
    // uneven share of the spill. Accumulate suffixes in reverse slot order.
    fn add_max(&self, wanted: u32, limited: bool, suffix: &mut Rolls) {
        let kept = self.eligible & (wanted | self.read);
        let unread = (self.eligible & !kept).count_ones() as usize;
        let mut line_max = 0f64;
        let mut read_max = 0f64;
        for n in self.min..=self.max {
            let random = 4 - n;
            let ups = (self.upgrades - (self.rolls - n as i32)) as f64;
            if n > 0 {
                let line_ups = if random == 0 { ups / 4. } else { 0. };
                line_max = line_max.max(1. + line_ups + self.rolls as f64 - n as f64);
            }
            let read = if limited {
                1
            } else {
                kept.count_ones() as usize - n
            };
            if random > unread && read > 0 {
                read_max = read_max
                    .max((random - unread) as f64 / read as f64 * (1. + ups / random as f64));
            }
        }
        for j in indices(kept) {
            let max = if wanted & (1 << j) != 0 {
                line_max.max(read_max)
            } else {
                read_max
            };
            suffix[j] += max * self.scale;
        }
    }
}

struct Spill {
    score: Score,
    pieces: [Piece; P],
    wanted: u32,
    cols: Counts,
    steps: Rolls,
    stats: Rolls,
    suffix: [Rolls; P],
    monotone: bool,
    limited: bool,
    bounds: Bounds,
    placed: Counts,
    current: Layout,
    best: Layout,
    incumbent: Value,
    found: bool,
    remaining: f64,
    stopped: bool,
}

impl Spill {
    fn evaluate(&self, upper: Option<&Rolls>) -> Value {
        for j in 0..N {
            if self.cols[j] >= 0 {
                let mut value = self.stats[j];
                if let Some(s) = upper {
                    if s[j] > 0. {
                        value += s[j] * self.steps[j];
                    }
                }
                unsafe { *buffer().add(self.cols[j] as usize) = value };
            }
        }
        let mut deficit = 0.;
        let total = (self.score)(buffer(), &mut deficit);
        Value { total, deficit }
    }

    fn visit(&mut self, i: usize) {
        self.remaining -= 1.;
        if self.remaining < 0. {
            self.stopped = true;
            return;
        }
        if self.limited && (0..N).any(|j| self.placed[j] > self.bounds.hi[j]) {
            return;
        }
        if i == P {
            if self.limited && (0..N).any(|j| self.placed[j] < self.bounds.lo[j]) {
                return;
            }
            let value = self.evaluate(None);
            if value.better(self.incumbent) {
                self.incumbent = value;
                self.best = self.current;
                self.found = true;
            }
            return;
        }
        if self.monotone
            && !self
                .evaluate(Some(&self.suffix[i]))
                .can_beat(self.incumbent)
        {
            return;
        }
        let p = self.pieces[i];
        for n in p.min..=p.max {
            self.lines(i, p.eligible & self.wanted, 0, n);
            if self.stopped {
                return;
            }
        }
    }

    fn lines(&mut self, i: usize, mut available: u32, lines: u32, need: usize) {
        if need == 0 {
            let p = &self.pieces[i];
            let n = lines.count_ones() as usize;
            let rolls = p.settled(lines, n);
            self.ups(i, lines, p.rolls - n as i32, &rolls);
            return;
        }
        while available.count_ones() as usize >= need {
            let bit = available & available.wrapping_neg();
            available ^= bit;
            self.lines(i, available, lines | bit, need - 1);
            if self.stopped {
                return;
            }
        }
    }

    fn ups(&mut self, i: usize, lines: u32, remaining: i32, rolls: &Rolls) {
        if lines != 0 {
            let j = lines.trailing_zeros() as usize;
            let rest = lines & (lines - 1);
            let first = if rest == 0 { remaining } else { 0 };
            for u in first..=remaining {
                self.current[i][j] = 1 + u;
                self.ups(i, rest, remaining - u, rolls);
                if self.stopped {
                    break;
                }
            }
            self.current[i][j] = 0;
            return;
        }
        let mut delta = [0.; N];
        for j in 0..N {
            let count = self.current[i][j];
            self.placed[j] += count;
            let r = (rolls[j] + (count - 1).max(0) as f64) * self.pieces[i].scale;
            if self.cols[j] >= 0 && r != 0. {
                delta[j] = r * self.steps[j];
                self.stats[j] += delta[j];
            }
        }
        self.visit(i + 1);
        // Undo by subtraction, not a snapshot, to match JS rounding across siblings.
        for j in 0..N {
            self.placed[j] -= self.current[i][j];
            if delta[j] != 0. {
                self.stats[j] -= delta[j];
            }
        }
    }
}

// Reuse the uniform/mixed scratch record. Return 1 for an improvement,
// 2 for budget exhaustion without improvement, otherwise keep the incumbent.
#[no_mangle]
pub unsafe extern "C" fn spill(score: Score) -> i32 {
    let a = &mut *(&raw mut INPUT);
    let cols: Counts = core::array::from_fn(|j| a[10 + j] as i32);
    let mut s = Spill {
        score,
        wanted: a[0] as u32,
        monotone: a[1] != 0.,
        limited: a[2] != 0.,
        remaining: a[3],
        incumbent: Value {
            total: a[4],
            deficit: a[5],
        },
        cols,
        stats: cols.map(|c| if c < 0 { 0. } else { *buffer().add(c as usize) }),
        steps: core::array::from_fn(|j| a[20 + j]),
        bounds: Bounds {
            lo: core::array::from_fn(|j| a[30 + j] as i32),
            hi: core::array::from_fn(|j| a[40 + j] as i32),
        },
        pieces: core::array::from_fn(|i| {
            let k = 50 + 10 * i;
            Piece {
                eligible: a[k] as u32,
                read: a[k + 1] as u32,
                held: a[k + 2] as u32,
                min: a[k + 3] as usize,
                max: a[k + 4] as usize,
                rolls: a[k + 5] as i32,
                upgrades: a[k + 6] as i32,
                scale: a[k + 7],
                slot: a[k + 8] as usize,
            }
        }),
        suffix: [[0.; N]; P],
        placed: [0; N],
        current: [[0; N]; P],
        best: [[0; N]; P],
        found: false,
        stopped: false,
    };
    if s.monotone {
        let mut suffix = [0.; N];
        for i in (0..P).rev() {
            s.pieces[i].add_max(s.wanted, s.limited, &mut suffix);
            s.suffix[i] = suffix;
        }
    }
    s.visit(0);
    if s.found {
        for i in 0..P {
            for j in 0..N {
                a[100 + 10 * i + j] = s.best[i][j] as f64;
            }
        }
        1
    } else if s.stopped {
        2
    } else {
        0
    }
}
