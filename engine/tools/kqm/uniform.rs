//! Shared tier packing and fixed-line 5-star branch-and-bound.
//! JS retains the root cutoff, warm start, analysis and final layout witness.
use super::{buffer, Score};
mod kqms;
mod mixed;
mod non_mono;
mod spill;

const N: usize = 10;
const P: usize = 5;
const MASKS: usize = 1 << P;
type Counts = [i32; N];

// Same f64 slots as bindRecord in wasmScreen.ts. Kept separate from the
// screen records so alternating searches never invalidate the bound problem.
const RECORD: usize = 280;
static mut INPUT: [f64; RECORD * 2 + 62] = [0.; RECORD * 2 + 62];

#[no_mangle]
pub extern "C" fn uniform_buffer() -> *mut f64 {
    (&raw mut INPUT).cast()
}

#[derive(Clone, Copy, Default)]
struct Value {
    total: f64,
    deficit: f64,
}

impl Value {
    fn beats(self, other: Self, margin: f64) -> bool {
        self.deficit < other.deficit - 1e-9
            || (self.deficit <= other.deficit + 1e-9
                && self.total > other.total + other.total.abs() * margin)
    }
    fn better(self, other: Self) -> bool {
        self.beats(other, 1e-12)
    }
    fn can_beat(self, other: Self) -> bool {
        self.beats(other, 1e-13)
    }
}

#[derive(Clone, Copy, Default)]
struct Stat {
    col: i32,
    base: f64,
    step: f64,
    eligible: usize,
    max: i32,
    min_lines: [u8; 31], // at most five lines of six rolls each
}

#[derive(Clone, Copy, Default)]
struct Group {
    pct: usize,
    flat: i32,
    max_flat: i32,
    covers: bool,
}

#[derive(Default)]
struct Packer {
    stats: [Stat; N],
    m: usize,
    lines: [i32; P],
    total_lines: i32,
    capacity: [i32; MASKS],
}

// JS still chooses the canonical masks for the winning vector.
struct Packing<'a> {
    packer: &'a Packer,
    counts: &'a Counts,
    order: [usize; N],
    len: usize,
    min: [i32; N + 1],
    max: [i32; N + 1],
    available: [[i32; P]; N + 1],
    left: [i32; P],
    used: [i32; MASKS],
}

impl Packer {
    fn crit_splits(&self, counts: &mut Counts, cr_pos: usize, cd_pos: usize, total: i32) -> u32 {
        let lo = 0.max(total - self.stats[cd_pos].max);
        let hi = total.min(self.stats[cr_pos].max);
        let mut feasible = 0u32;
        for cr in lo..=hi {
            counts[cr_pos] = cr;
            counts[cd_pos] = total - cr;
            if self.fits(counts) {
                feasible |= 1 << cr;
            }
        }
        feasible
    }

    fn fits(&self, counts: &Counts) -> bool {
        self.fits_with::<false>(counts, &[0; P])
    }

    fn fits_with<const FREE: bool>(&self, counts: &Counts, slack: &[i32; P]) -> bool {
        let mut a = Packing {
            packer: self,
            counts,
            order: [0; N],
            len: 0,
            min: [0; N + 1],
            max: [0; N + 1],
            available: [[0; P]; N + 1],
            left: self.lines,
            used: [0; MASKS],
        };
        for k in 0..self.m {
            let r = counts[k];
            if r == 0 {
                continue;
            }
            let stat = &self.stats[k];
            if r > stat.max {
                return false;
            }
            let mut j = a.len;
            while j > 0 {
                let prev = a.order[j - 1];
                let diff = self.stats[prev].eligible.count_ones() as i32
                    - stat.eligible.count_ones() as i32;
                if diff < 0 || (diff == 0 && counts[prev] >= r) {
                    break;
                }
                a.order[j] = prev;
                j -= 1;
            }
            a.order[j] = k;
            a.len += 1;
        }
        for i in (0..a.len).rev() {
            let k = a.order[i];
            let stat = &self.stats[k];
            a.min[i] = a.min[i + 1] + stat.min_lines[counts[k] as usize] as i32;
            a.max[i] = a.max[i + 1] + counts[k].min(stat.eligible.count_ones() as i32);
            for p in 0..P {
                a.available[i][p] = a.available[i + 1][p] + ((stat.eligible >> p) & 1) as i32;
            }
        }
        a.place::<FREE>(0, self.total_lines, slack)
    }
}

impl Packing<'_> {
    fn place<const FREE: bool>(&mut self, i: usize, need: i32, slack: &[i32; P]) -> bool {
        if i == self.len {
            return need == 0 || (FREE && (0..P).all(|p| self.left[p] <= slack[p]));
        }
        if need < self.min[i] || (!FREE && need > self.max[i]) {
            return false;
        }
        let k = self.order[i];
        let r = self.counts[k];
        let mut eligible = self.packer.stats[k].eligible;
        let mut required = 0;
        let mut optional_lines = 0;
        let mut minimum = if FREE { 0 } else { need };
        for p in 0..P {
            let least = if FREE {
                (self.left[p] - slack[p]).max(0)
            } else {
                self.left[p]
            };
            if FREE {
                minimum += least;
            }
            if least > self.available[i][p] {
                return false;
            }
            if self.left[p] == 0 {
                eligible &= !(1 << p);
            } else if least > self.available[i + 1][p] {
                required |= 1 << p;
            } else if FREE && least == 0 {
                optional_lines |= 1 << p;
            }
        }
        if FREE && minimum > self.max[i] {
            return false;
        }
        // Enumerate every subset containing the forced lines, including
        // single-roll stats. Hall's condition on all supersets of the new
        // mask guarantees that upgrades can be assigned to their lines.
        let optional = eligible & !required;
        let mut sub = optional;
        loop {
            let mask = required | sub;
            let n = mask.count_ones() as i32;
            let ups = r - n;
            let extra = mask & optional_lines;
            if n > 0
                && ups >= 0
                && need - n >= self.min[i + 1]
                && minimum - n + extra.count_ones() as i32 <= self.max[i + 1]
                && (ups == 0 || self.reserve(mask, ups))
            {
                // capU assumes minimum lines. Each extra line displaces one
                // upgrade on its own piece and in every superset containing it.
                if !FREE || self.reserve_lines(extra) {
                    for p in 0..P {
                        self.left[p] -= ((mask >> p) & 1) as i32;
                    }
                    if self.place::<FREE>(i + 1, need - n, slack) {
                        return true;
                    }
                    for p in 0..P {
                        self.left[p] += ((mask >> p) & 1) as i32;
                        if FREE && extra & (1 << p) != 0 {
                            self.adjust(1 << p, -1);
                        }
                    }
                }
                if ups > 0 {
                    self.adjust(mask, -ups);
                }
            }
            if sub == 0 {
                return false;
            }
            sub = (sub - 1) & optional;
        }
    }

    fn reserve_lines(&mut self, extra: usize) -> bool {
        let mut left = extra;
        while left != 0 {
            let bit = left & left.wrapping_neg();
            if !self.reserve(bit, 1) {
                let mut undo = extra ^ left;
                while undo != 0 {
                    self.adjust(undo & undo.wrapping_neg(), -1);
                    undo &= undo - 1;
                }
                return false;
            }
            left ^= bit;
        }
        true
    }

    fn reserve(&mut self, mask: usize, ups: i32) -> bool {
        let mut s = mask;
        while s < MASKS {
            if self.used[s] + ups > self.packer.capacity[s] {
                return false;
            }
            s = (s + 1) | mask;
        }
        self.adjust(mask, ups);
        true
    }
    fn adjust(&mut self, mask: usize, delta: i32) {
        let mut s = mask;
        while s < MASKS {
            self.used[s] += delta;
            s = (s + 1) | mask;
        }
    }
}

#[derive(Default)]
struct Limits {
    caps: [(usize, i32); 30],
    num_caps: usize,
    remaining: i32,
    max_crit: i32,
}

struct Search {
    score: Score,
    packer: Packer,
    groups: [Group; N],
    g: usize,
    limits: Limits,
    cr: usize,
    cd: usize,
    hint: i32,
    current: Counts,
    best: Counts,
    incumbent: Value,
    found: bool,
}

// Both critCanBeat and bestCritSplit visit the better upper bound first.
// DECIDE stops at the first passing probe. At a leaf, the feasible CR
// values are already known, and each improvement raises the threshold.
struct Crit<'a> {
    search: &'a mut Search,
    total: i32,
    feasible: u32,
    skip: i32,
    hit: i32,
    threshold: Value,
}

impl Search {
    fn set(&self, k: usize, count: i32) {
        let stat = &self.packer.stats[k];
        if stat.col >= 0 {
            unsafe {
                *buffer().add(stat.col as usize) = stat.base + count as f64 * stat.step;
            }
        }
    }

    fn pair(&self, cr: i32, cd: i32) -> Value {
        self.set(self.cr, cr);
        self.set(self.cd, cd);
        let mut deficit = 0.;
        let total = (self.score)(buffer(), &mut deficit);
        Value { total, deficit }
    }

    fn can_beat(&mut self, budget: i32) -> bool {
        self.crit_bound(
            budget.min(self.limits.max_crit),
            0,
            self.packer.stats[self.cr].max,
            self.packer.stats[self.cd].max,
            false,
        )
    }

    fn crit_bound(
        &mut self,
        total: i32,
        min_cr: i32,
        max_cr: i32,
        max_cd: i32,
        concave: bool,
    ) -> bool {
        let lo = min_cr.max(total - max_cd);
        let hi = total.min(max_cr);
        if lo > hi {
            return false;
        }
        let mut c = Crit::new(self, total, 0);
        if c.hint::<true>(lo, hi) {
            return true;
        }
        if lo == hi && c.skip >= 0 {
            return false;
        }
        let corner = c.search.pair(hi, total - lo);
        if !corner.can_beat(c.threshold) {
            return false;
        }
        if lo == hi {
            c.search.hint = lo;
            return true;
        }
        if concave {
            let (mut l, mut h) = (lo, hi);
            while l < h {
                let mid = (l + h) / 2;
                let a = c.search.pair(mid, total - mid);
                if a.can_beat(c.threshold) {
                    c.search.hint = mid;
                    return true;
                }
                let b = c.search.pair(mid + 1, total - mid - 1);
                if b.can_beat(c.threshold) {
                    c.search.hint = mid + 1;
                    return true;
                }
                if b.deficit < a.deficit - 1e-9
                    || (b.deficit <= a.deficit + 1e-9 && b.total > a.total)
                {
                    l = mid + 1;
                } else {
                    h = mid;
                }
            }
            c.skip = -1;
            return c.probe::<true>(l);
        }
        c.visit::<true>(lo, hi)
    }

    fn leaf(&mut self, total: i32) {
        let feasible = self
            .packer
            .crit_splits(&mut self.current, self.cr, self.cd, total);
        if feasible == 0 {
            return;
        }
        let lo = feasible.trailing_zeros() as i32;
        let hi = 31 - feasible.leading_zeros() as i32;
        let (cr, value) = if lo == hi {
            (lo, self.pair(lo, total - lo))
        } else {
            let corner = self.pair(hi, total - lo);
            if !corner.can_beat(self.incumbent) {
                return;
            }
            let mut c = Crit::new(self, total, feasible);
            c.hint::<false>(lo, hi);
            if corner.can_beat(c.threshold) {
                c.visit::<false>(lo, hi);
            }
            if c.hit < 0 {
                return;
            }
            c.search.hint = c.hit;
            (c.hit, c.threshold)
        };
        if value.better(self.incumbent) {
            self.hint = cr;
            self.incumbent = value;
            self.best = self.current;
            self.best[self.cr] = cr;
            self.best[self.cd] = total - cr;
            self.found = true;
        }
    }
}

impl<'a> Crit<'a> {
    fn new(search: &'a mut Search, total: i32, feasible: u32) -> Self {
        Self {
            threshold: search.incumbent,
            search,
            total,
            feasible,
            skip: -1,
            hit: -1,
        }
    }
    fn hint<const DECIDE: bool>(&mut self, lo: i32, hi: i32) -> bool {
        if self.search.hint < 0 {
            return false;
        }
        let r = self.search.hint.clamp(lo, hi);
        let done = self.probe::<DECIDE>(r);
        self.skip = r;
        done
    }
    fn probe<const DECIDE: bool>(&mut self, r: i32) -> bool {
        if r == self.skip || (!DECIDE && self.feasible & (1 << r) == 0) {
            return false;
        }
        let value = self.search.pair(r, self.total - r);
        if DECIDE {
            if value.can_beat(self.threshold) {
                self.search.hint = r;
                return true;
            }
        } else if value.better(self.threshold) {
            self.threshold = value;
            self.hit = r;
        }
        false
    }
    fn visit<const DECIDE: bool>(&mut self, a: i32, b: i32) -> bool {
        let mid = (a + b) / 2;
        if b - a <= 2 {
            return (b - a == 2 && self.probe::<DECIDE>(mid))
                || self.probe::<DECIDE>(a)
                || (a != b && self.probe::<DECIDE>(b));
        }
        if self.probe::<DECIDE>(mid) {
            return true;
        }
        let left = if mid - 1 == a {
            if self.probe::<DECIDE>(a) {
                return true;
            }
            None
        } else {
            Some(self.search.pair(mid - 1, self.total - a))
        };
        let right = self.search.pair(b, self.total - (mid + 1));
        let go_l = left.is_some_and(|v| v.can_beat(self.threshold));
        let go_r = right.can_beat(self.threshold);
        if go_r && (!go_l || right.better(left.unwrap())) {
            self.visit::<DECIDE>(mid + 1, b)
                || (go_l
                    && left.unwrap().can_beat(self.threshold)
                    && self.visit::<DECIDE>(a, mid - 1))
        } else {
            (go_l && self.visit::<DECIDE>(a, mid - 1))
                || (go_r && right.can_beat(self.threshold) && self.visit::<DECIDE>(mid + 1, b))
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Bounds {
    lo: Counts,
    hi: Counts,
}

impl Limits {
    fn simplex(&self, g: usize, b: &mut Bounds) -> bool {
        let min = self.remaining - self.max_crit;
        for _ in 0..2 {
            let low: i32 = b.lo[..g].iter().sum();
            let high: i32 = b.hi[..g].iter().sum();
            if low > self.remaining || high < min {
                return false;
            }
            let mut changed = false;
            for i in 0..g {
                let lo = b.lo[i].max(min - high + b.hi[i]);
                let hi = b.hi[i].min(self.remaining - low + b.lo[i]);
                if lo > hi {
                    return false;
                }
                changed |= lo != b.lo[i] || hi != b.hi[i];
                b.lo[i] = lo;
                b.hi[i] = hi;
            }
            if !changed {
                break;
            }
        }
        true
    }

    fn tighten(&self, g: usize, b: &mut Bounds) -> bool {
        if !self.simplex(g, b) {
            return false;
        }
        for &(mask, cap) in &self.caps[..self.num_caps] {
            let mut slack = cap;
            for i in 0..g {
                if mask & (1 << i) != 0 {
                    slack -= b.lo[i];
                }
            }
            if slack < 0 {
                return false;
            }
            for i in 0..g {
                if mask & (1 << i) != 0 {
                    b.hi[i] = b.hi[i].min(slack + b.lo[i]);
                }
            }
        }
        self.simplex(g, b)
    }
}

impl Search {
    fn expand(&mut self, i: usize, rolls: &Counts, crit: i32) {
        if i == self.g {
            return self.leaf(crit);
        }
        let group = self.groups[i];
        let total = rolls[i];
        let min_flat = 0.max(total - self.packer.stats[group.pct].max);
        let max_flat = group
            .max_flat
            .min(if group.covers { total / 2 } else { total });
        for flat in min_flat..=max_flat {
            self.current[group.pct] = total - flat;
            self.set(group.pct, total - flat);
            if group.flat >= 0 {
                self.current[group.flat as usize] = flat;
                self.set(group.flat as usize, flat);
            }
            self.expand(i + 1, rolls, crit);
        }
    }

    fn branch(&mut self, mut b: Bounds) {
        if !self.limits.tighten(self.g, &mut b) {
            return;
        }
        let mut crit = self.limits.remaining;
        let mut widest = 0;
        let mut split = 0;
        for i in 0..self.g {
            crit -= b.lo[i];
            let span = b.hi[i] - b.lo[i];
            if span > widest {
                widest = span;
                split = i;
            }
        }
        if widest == 0 {
            if (0..=self.limits.max_crit).contains(&crit) {
                self.expand(0, &b.lo, crit);
            }
            return;
        }
        for i in 0..self.g {
            let group = self.groups[i];
            let pct = b.hi[i].min(self.packer.stats[group.pct].max);
            self.set(group.pct, pct);
            if group.flat >= 0 {
                let flat = group.flat as usize;
                if pct == b.hi[i] {
                    // setGroupUpper restores the base directly, preserving signed zero.
                    let stat = &self.packer.stats[flat];
                    if stat.col >= 0 {
                        unsafe {
                            *buffer().add(stat.col as usize) = stat.base;
                        }
                    }
                } else {
                    self.set(flat, b.hi[i] - pct);
                }
            }
        }
        if !self.can_beat(crit) {
            return;
        }
        let mid = (b.lo[split] + b.hi[split]) / 2;
        let mut left = b;
        left.hi[split] = mid;
        self.branch(left);
        b.lo[split] = mid + 1;
        self.branch(b);
    }
}

unsafe fn read_packer(a: &[f64]) -> Packer {
    let mut packer = Packer {
        stats: [Stat::default(); N],
        m: a[0] as usize,
        lines: core::array::from_fn(|i| a[10 + i] as i32),
        total_lines: a[9] as i32,
        capacity: core::array::from_fn(|i| a[15 + i] as i32),
    };

    for k in 0..packer.m {
        let j = 47 + 5 * k;
        let col = a[j] as i32;
        let mut stat = Stat {
            col,
            base: if col < 0 {
                0.
            } else {
                *buffer().add(col as usize)
            },
            step: a[j + 1],
            eligible: a[j + 2] as usize,
            max: a[j + 3] as i32,
            min_lines: [0; 31],
        };
        let min = a.as_ptr().add(240).cast::<u8>().add(31 * k);
        core::ptr::copy_nonoverlapping(min, stat.min_lines.as_mut_ptr(), 31);
        packer.stats[k] = stat;
    }
    packer
}

fn read_limits(a: &[f64]) -> Limits {
    Limits {
        remaining: a[4] as i32,
        num_caps: a[8] as usize,
        caps: core::array::from_fn(|i| (a[157 + 2 * i] as usize, a[158 + 2 * i] as i32)),
        max_crit: a[227] as i32,
    }
}

unsafe fn read_search(a: &[f64], score: Score) -> (Search, Bounds) {
    let mut root = Bounds::default();
    let g = a[1] as usize;
    let mut groups = [Group::default(); N];
    for i in 0..g {
        let j = 97 + 6 * i;
        groups[i] = Group {
            pct: a[j] as usize,
            flat: a[j + 1] as i32,
            max_flat: a[j + 2] as i32,
            covers: a[j + 3] != 0.,
        };
        root.lo[i] = a[j + 4] as i32;
        root.hi[i] = a[j + 5] as i32;
    }
    let search = Search {
        score,
        packer: read_packer(a),
        groups,
        g,
        current: core::array::from_fn(|k| a[51 + 5 * k] as i32),
        cr: a[2] as usize,
        cd: a[3] as usize,
        limits: read_limits(a),
        hint: a[5] as i32,
        incumbent: Value {
            total: a[6],
            deficit: a[7],
        },
        best: [0; N],
        found: false,
    };
    (search, root)
}

#[no_mangle]
pub unsafe extern "C" fn uniform(score: Score) -> bool {
    let a = &mut *(&raw mut INPUT);
    let (mut search, root) = read_search(a, score);
    search.branch(root);
    if search.found {
        for i in 0..search.packer.m {
            a[217 + i] = search.best[i] as f64;
        }
    }
    search.found
}
