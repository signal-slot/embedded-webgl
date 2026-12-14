// The automation timeline of an AudioParam
// (https://webaudio.github.io/web-audio-api/#AudioParam).
//
// A timeline is the list of the automation events of one param, in the
// order of their times, and the value the param has before the first one.
// Its value at a time is a pure function of that list: nothing is kept from
// one evaluation to the next.  So the page's thread can build a new list
// and hand it to the audio thread, which swaps it in between two render
// quanta and allocates nothing.
//
// The page's thread changes the list (insert, cancel, ...), then calls
// finish(): that writes into each event where it starts from (`t0`, `v0`),
// so that the audio thread only reads.

use std::sync::Arc;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    SetValue,
    Linear,
    Exponential,
    /// setTargetAtTime: `value` is the target, `tau` the time constant.
    Target,
    /// setValueCurveAtTime: `tau` is the duration the curve was given.
    Curve,
}

#[derive(Clone, Debug)]
pub struct Ev {
    pub kind: Kind,
    pub time: f64,
    pub value: f32,
    pub tau: f64,
    /// Curve: where it ends.  time + tau, or earlier after cancelAndHoldAtTime.
    pub end: f64,
    /// A ramp: where it starts.  Target: `v0` is the value just before it.
    pub t0: f64,
    pub v0: f32,
    /// Target: `v0` no longer depends on the events before (they were dropped).
    pub fixed: bool,
    pub curve: Option<Arc<[f32]>>,
}

impl Ev {
    pub fn new(kind: Kind, value: f32, time: f64) -> Ev {
        Ev { kind, time, value, tau: 0.0, end: time, t0: time, v0: value, fixed: false, curve: None }
    }

    fn is_ramp(&self) -> bool {
        matches!(self.kind, Kind::Linear | Kind::Exponential)
    }

    /// The value of a curve at `t`, which is inside it.
    fn curve_at(&self, t: f64) -> f32 {
        let Some(curve) = &self.curve else { return self.value };
        let last = curve.len() - 1;
        if self.tau <= 0.0 {
            return curve[last];
        }
        let position = last as f64 / self.tau * (t - self.time);
        if position <= 0.0 {
            return curve[0];
        }
        let k = position.floor() as usize;
        if k >= last {
            return curve[last];
        }
        let fraction = position - k as f64;
        (curve[k] as f64 + (curve[k + 1] as f64 - curve[k] as f64) * fraction) as f32
    }

    /// The value a curve keeps after its end.
    fn curve_end(&self) -> f32 {
        match &self.curve {
            Some(curve) if self.end >= self.time + self.tau => curve[curve.len() - 1],
            _ => self.curve_at(self.end),
        }
    }

    /// The value of a ramp at `t`.
    fn ramp_at(&self, t: f64) -> f32 {
        if t >= self.time {
            return self.value;
        }
        if t <= self.t0 {
            return self.v0;
        }
        let (v0, v1) = (self.v0 as f64, self.value as f64);
        let x = (t - self.t0) / (self.time - self.t0);
        match self.kind {
            Kind::Linear => (v0 + (v1 - v0) * x) as f32,
            // The standard: a ramp that would cross or start at zero keeps its first value.
            _ if v0 == 0.0 || v0 * v1 < 0.0 => self.v0,
            _ => (v0 * (v1 / v0).powf(x)) as f32,
        }
    }

    /// The value at `t` when this is the last event at or before `t` and no ramp follows.
    fn hold_at(&self, t: f64) -> f32 {
        match self.kind {
            Kind::SetValue | Kind::Linear | Kind::Exponential => self.value,
            Kind::Target => {
                if self.tau <= 0.0 {
                    return self.value;
                }
                let (v0, v1) = (self.v0 as f64, self.value as f64);
                (v1 + (v0 - v1) * (-(t - self.time) / self.tau).exp()) as f32
            }
            Kind::Curve => {
                if t < self.end {
                    self.curve_at(t)
                } else {
                    self.curve_end()
                }
            }
        }
    }

    /// Whether hold_at() gives one value from `t` on.
    fn holds_constant(&self, t: f64) -> bool {
        match self.kind {
            Kind::SetValue | Kind::Linear | Kind::Exponential => true,
            Kind::Target => self.tau <= 0.0 || self.v0 == self.value,
            Kind::Curve => t >= self.end,
        }
    }
}

/// The value at `t` when events[index] is the last event at or before `t`
/// (`index` is None before the first event).
fn value_with(events: &[Ev], base: f32, index: Option<usize>, t: f64) -> f32 {
    let Some(i) = index else { return base };
    let event = &events[i];
    if let Some(next) = events.get(i + 1) {
        // A ramp starts where the event before it ends.  A curve plays to its end first.
        if next.is_ramp() && !(event.kind == Kind::Curve && t < event.end) {
            return next.ramp_at(t);
        }
    }
    event.hold_at(t)
}

/// The last event at or before `t`.
fn index_at(events: &[Ev], t: f64) -> Option<usize> {
    events.partition_point(|event| event.time <= t).checked_sub(1)
}

pub fn value_at(events: &[Ev], base: f32, t: f64) -> f32 {
    value_with(events, base, index_at(events, t), t)
}

/// Why an event cannot be added: a DOMException named NotSupportedError.
pub struct Overlap;

#[derive(Clone, Default)]
pub struct Timeline {
    /// The value before the first event.
    pub base: f32,
    pub events: Vec<Ev>,
}

impl Timeline {
    pub fn value_at(&self, t: f64) -> f32 {
        value_at(&self.events, self.base, t)
    }

    /// Adds an event.  `now` is the context's time: a ramp with nothing
    /// before it starts from the value of now, as the standard says.
    pub fn insert(&mut self, event: Ev, now: f64) -> Result<(), Overlap> {
        // Nothing may be scheduled inside a curve, and a curve not over anything.
        for other in &self.events {
            let inside_other = other.kind == Kind::Curve && event.time > other.time && event.time < other.end;
            let other_inside = event.kind == Kind::Curve && other.time > event.time && other.time < event.end;
            let curves_cross = event.kind == Kind::Curve && other.kind == Kind::Curve && other.time < event.end && event.time < other.end;
            if inside_other || other_inside || curves_cross {
                return Err(Overlap);
            }
        }
        if event.is_ramp() {
            match index_at(&self.events, event.time) {
                None => {
                    let value = self.value_at(now);
                    self.put(Ev::new(Kind::SetValue, value, now));
                }
                // A setTarget that has begun: the ramp goes on from where it is now.
                Some(i) if self.events[i].kind == Kind::Target && self.events[i].time <= now && now < event.time => {
                    self.resolve();
                    let value = self.value_at(now);
                    self.put(Ev::new(Kind::SetValue, value, now));
                }
                _ => {}
            }
        }
        self.put(event);
        Ok(())
    }

    /// An event of the same kind at the same time is replaced; else the new
    /// one goes after the events of its time.
    fn put(&mut self, event: Ev) {
        if let Some(same) = self.events.iter_mut().find(|other| other.time == event.time && other.kind == event.kind) {
            *same = event;
            return;
        }
        let at = self.events.partition_point(|other| other.time <= event.time);
        self.events.insert(at, event);
    }

    /// cancelScheduledValues.
    pub fn cancel(&mut self, time: f64) {
        self.events.retain(|event| event.time < time && !(event.kind == Kind::Curve && time < event.end));
    }

    /// cancelAndHoldAtTime.
    pub fn cancel_and_hold(&mut self, time: f64) {
        self.resolve();
        let index = index_at(&self.events, time);
        let after = index.map_or(0, |i| i + 1);
        let held = self.value_at(time);
        if self.events.get(after).is_some_and(|next| next.is_ramp()) && !index.is_some_and(|i| self.events[i].kind == Kind::Curve && time < self.events[i].end) {
            // The ramp ends early, at the value it has then.
            let ramp = &mut self.events[after];
            ramp.time = time;
            ramp.value = held;
            self.events.truncate(after + 1);
            return;
        }
        self.events.truncate(after);
        let Some(i) = index else { return };
        match self.events[i].kind {
            Kind::Target => {
                let mut hold = Ev::new(Kind::SetValue, held, time);
                hold.fixed = true;
                self.events.push(hold);
            }
            Kind::Curve if time < self.events[i].end => self.events[i].end = time,
            _ => {}
        }
    }

    /// Writes into every event what it starts from.
    fn resolve(&mut self) {
        for i in 0..self.events.len() {
            if self.events[i].is_ramp() {
                let (t0, v0) = match i.checked_sub(1).map(|p| &self.events[p]) {
                    None => (self.events[i].time, self.base),
                    Some(previous) => match previous.kind {
                        // A ramp takes the place of a setTarget before it.
                        Kind::Target => (previous.time, previous.v0),
                        Kind::Curve => (previous.end, previous.curve_end()),
                        _ => (previous.time, previous.value),
                    },
                };
                self.events[i].t0 = t0;
                self.events[i].v0 = v0;
            } else if self.events[i].kind == Kind::Target && !self.events[i].fixed {
                let time = self.events[i].time;
                self.events[i].v0 = value_at(&self.events[..i], self.base, time);
            }
        }
    }

    /// Call after a change.  Drops the events that no longer matter at
    /// `now`: a page that sets a value in every frame must not grow the list.
    pub fn finish(&mut self, now: f64) {
        self.resolve();
        let Some(i) = index_at(&self.events, now) else { return };
        if i == 0 {
            return;
        }
        let last = &mut self.events[i];
        match last.kind {
            // A ramp that has ended is the value it reached.
            Kind::Linear | Kind::Exponential => *last = Ev::new(Kind::SetValue, last.value, last.time),
            Kind::Target => last.fixed = true,
            _ => {}
        }
        self.base = last.v0;
        self.events.drain(..i);
    }
}

/// A timeline on the audio thread, with the place it was read at last.
#[derive(Default)]
pub struct Reader {
    pub timeline: Timeline,
    cursor: usize,
}

impl Reader {
    pub fn set(&mut self, timeline: &mut Timeline) {
        std::mem::swap(&mut self.timeline, timeline);
        self.cursor = 0;
    }

    /// The values of the 128 frames from `frame` on.  True when they are all the same.
    pub fn fill(&mut self, frame: u64, sample_rate: f64, a_rate: bool, out: &mut [f32; 128]) -> bool {
        let events = &self.timeline.events;
        let base = self.timeline.base;
        if events.is_empty() {
            out.fill(base);
            return true;
        }
        let start = frame as f64 / sample_rate;
        // `count` events are at or before the frame.
        let mut count = self.cursor.min(events.len());
        while count > 0 && events[count - 1].time > start {
            count -= 1;
        }
        while count < events.len() && events[count].time <= start {
            count += 1;
        }
        self.cursor = count;
        let first = value_with(events, base, count.checked_sub(1), start);
        if !a_rate {
            out.fill(first);
            return true;
        }
        // One value for the whole quantum: no event begins in it and nothing moves.
        let last_time = (frame + 127) as f64 / sample_rate;
        let next = events.get(count);
        let quiet = match next {
            Some(next) => next.time > last_time && !next.is_ramp(),
            None => true,
        };
        let still = match count.checked_sub(1) {
            None => true,
            Some(i) => events[i].holds_constant(start),
        };
        if quiet && still {
            out.fill(first);
            return true;
        }
        out[0] = first;
        for (n, value) in out.iter_mut().enumerate().skip(1) {
            let t = (frame + n as u64) as f64 / sample_rate;
            while count < events.len() && events[count].time <= t {
                count += 1;
            }
            *value = value_with(events, base, count.checked_sub(1), t);
        }
        false
    }
}
