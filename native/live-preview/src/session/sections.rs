use super::*;
use adapter::Section;

impl Section {
    pub(super) fn window(&self) -> Key {
        Key {
            revision: self.key.clone(),
            start: self.start,
            end: self.end,
            kind: Kind::Window,
        }
    }
}

#[derive(Default)]
pub(super) struct Preparation {
    pub sections: Vec<Section>,
    pub parallel: bool,
    pub can_join: bool,
    remix: Option<Key>,
    pub focus: u64,
    pub attempted: HashSet<u64>,
    changed: HashMap<u64, &'static str>,
    hits: usize,
    pub disk_hits: usize,
}

impl Preparation {
    pub(super) fn at(&self, frame: u64) -> Option<&Section> {
        self.sections
            .get(self.sections.partition_point(|s| s.end <= frame))
            .filter(|s| s.start <= frame)
    }

    pub(super) fn window_for(&self, key: &Key) -> Option<&Section> {
        if key.kind != Kind::Window {
            return None;
        }
        self.at(key.start)
            .filter(|s| s.start == key.start && s.end == key.end && s.key == key.revision)
    }

    pub(super) fn owns(&self, key: &Key) -> bool {
        match key.kind {
            Kind::Window => self.window_for(key).is_some(),
            Kind::Frame => self
                .at(key.start)
                .is_some_and(|s| s.picture == key.revision),
            Kind::Full => false,
        }
    }
}

impl Session {
    pub(super) fn plan_sections(
        &self,
        sections: Vec<Section>,
        parallel: bool,
        can_join: bool,
    ) -> Preparation {
        let mut plan = Preparation {
            sections,
            parallel,
            can_join,
            ..Default::default()
        };
        let available: HashSet<_> = self
            .cache
            .keys()
            .filter(|k| k.kind == Kind::Window && self.lookup(k).is_some())
            .map(|k| k.revision.as_str())
            .collect();
        // A whole-track sound edit needs one new mix. Reuse the verified
        // full picture even when the independent windows have been evicted.
        if !plan.sections.is_empty() {
            plan.remix = self.revisions.values().rev().find_map(|old| {
                if old.plan.sections.len() != plan.sections.len()
                    || old.version.full.is_none()
                    || !old.plan.sections.iter().zip(&plan.sections).all(|(a, b)| {
                        a.start == b.start && a.end == b.end && a.picture == b.picture
                    })
                {
                    return None;
                }
                make_key(&old.version, Kind::Full, 0, None)
            });
        }
        let old = self.revisions.last_key_value().map(|(_, r)| &r.plan);
        if let Some(old) = old {
            plan.focus = old.focus;
        }
        for (i, section) in plan.sections.iter().enumerate() {
            if available.contains(section.key.as_str()) {
                plan.hits += 1;
                continue;
            }
            if let Some(before) = old.and_then(|p| p.sections.get(i)) {
                if before.key != section.key {
                    plan.changed.insert(
                        section.start,
                        if before.picture == section.picture {
                            "audio"
                        } else {
                            "picture"
                        },
                    );
                }
            }
        }
        plan
    }

    // Resource paths stay opaque. Only the presentation bounds change
    // when a static section has another occurrence on the timeline.
    pub(super) fn reuse_sections(&mut self, generation: u64) {
        let Some(rev) = self.revisions.get(&generation) else {
            return;
        };
        let aliases: HashMap<_, _> = self
            .cache
            .iter()
            .filter(|(key, _)| key.kind == Kind::Window)
            .map(|(key, id)| (key.revision.clone(), id.clone()))
            .collect();
        for section in &rev.plan.sections {
            if let Some(id) = aliases.get(&section.key) {
                self.cache.insert(section.window(), id.clone());
            }
        }
    }

    pub(super) fn preparing(&self, key: &Key) -> bool {
        [&self.active, &self.background]
            .into_iter()
            .flatten()
            .any(|active| {
                let Job::Render(render) = &active.job else {
                    return false;
                };
                let running = render.key();
                running == key
                    || (key.kind == Kind::Window
                        && running.kind == Kind::Window
                        && running.revision == key.revision)
            })
    }

    pub(super) fn next_section(&self) -> Option<(u64, Key)> {
        let generation = self.snapshot.candidate.as_ref()?.generation;
        let revision = self.revisions.get(&generation)?;
        if !revision.handle || revision.version.full.is_some() {
            return None;
        }
        let plan = &revision.plan;
        if revision.full == FullPlayback::Pending
            && plan
                .remix
                .as_ref()
                .is_some_and(|key| self.lookup(key).is_some())
        {
            return None;
        }
        let focus = plan.sections.partition_point(|s| s.end <= plan.focus);
        // Give the oldest hole every sixth speculative slot. Explicit
        // requests are already served by the foreground queue.
        let fair = plan.attempted.len() % 6 == 5;
        plan.sections
            .iter()
            .enumerate()
            .filter(|(_, s)| !plan.attempted.contains(&s.start))
            .filter_map(|(i, s)| {
                let key = s.window();
                if self.cache.contains_key(&key) || self.preparing(&key) {
                    return None;
                }
                // After a remix the window can have old audio. Reuse just
                // its picture for a join. Explicit requests get fresh audio.
                let changed = plan.changed.contains_key(&s.start);
                if revision.full == FullPlayback::Pending
                    && !changed
                    && self.picture_for(s).is_some()
                {
                    return None;
                }
                Some((i, changed, key))
            })
            .min_by_key(|(i, changed, _)| {
                if *i == focus {
                    0
                } else if fair {
                    3
                } else if *i == focus + 1 {
                    1
                } else if *changed {
                    2
                } else {
                    3
                }
            })
            .map(|(_, _, key)| (generation, key))
    }

    // Pin the exact resources selected for packet copy until the adapter
    // replies. A sibling job may trigger eviction in the meantime.
    pub(super) fn picture_sources(&self, generation: u64, job: &Job) -> Vec<(Arc<Resource>, u64)> {
        let Job::Render(render) = job else {
            return vec![];
        };
        let key = render.key();
        let plan = &self.revisions[&generation].plan;
        let section_source = |section: &Section| {
            let file = self
                .lookup(&section.window())
                .map(|(_, file)| file)
                .or_else(|| self.picture_for(section))?;
            Some((file, section.end - section.start))
        };
        match key.kind {
            Kind::Frame => vec![],
            Kind::Window => plan
                .window_for(key)
                .and_then(section_source)
                .into_iter()
                .collect(),
            Kind::Full => {
                if let Some((_, file)) = plan.remix.as_ref().and_then(|k| self.lookup(k)) {
                    return vec![(file, key.end)];
                }
                // A previous full picture already has the correct clock.
                // Multiple windows need both compatible clocks and coverage.
                if !plan.can_join && plan.sections.len() > 1 {
                    return vec![];
                }
                plan.sections
                    .iter()
                    .map(section_source)
                    .collect::<Option<Vec<_>>>()
                    .unwrap_or_default()
            }
        }
    }

    fn picture_for(&self, section: &Section) -> Option<Arc<Resource>> {
        self.lookup(self.pictures.get(&section.picture)?)
            .map(|(_, file)| file)
    }

    pub(super) fn cache_status(&self) -> Option<Value> {
        let generation = self.snapshot.candidate.as_ref()?.generation;
        let rev = self.revisions.get(&generation)?;
        let plan = &rev.plan;
        if plan.sections.is_empty() {
            return None;
        }
        let timeline = &rev.version.timeline;
        let total = timeline.frame_count;
        let mut cached = 0;
        let workers = [&self.active, &self.background]
            .into_iter()
            .flatten()
            .filter(|a| a.generation == generation && matches!(a.job, Job::Render(_)))
            .count();
        let remixing = plan.remix.is_some()
            && self.active.as_ref().is_some_and(|a| {
                a.generation == generation && matches!(a.job, Job::Render(RenderJob::Full(_)))
            });
        let ranges = plan
            .sections
            .iter()
            .map(|s| {
                let key = s.window();
                let reason = plan.changed.get(&s.start);
                let state = if rev.version.full.is_some() || self.cache.contains_key(&key) {
                    cached += s.end - s.start;
                    "ready"
                } else if remixing || self.preparing(&key) {
                    "rendering"
                } else if reason.is_some() {
                    "invalidated"
                } else {
                    "pending"
                };
                json!({"start":s.start,"end":s.end,"state":state,"reason":reason})
            })
            .collect::<Vec<_>>();
        let seconds = timeline.frame_rate.denominator as f64 / timeline.frame_rate.numerator as f64;
        let bytes = self
            .resources
            .lock()
            .unwrap()
            .values()
            .map(|r| r.length)
            .sum::<u64>();
        Some(json!({
            "generation":generation,
            "ranges":ranges,
            "hits":plan.hits,
            "diskHits":plan.disk_hits,
            "misses":plan.sections.len() - plan.hits,
            "activeWorkers":workers,
            "durationSeconds":total as f64*seconds,
            "cachedSeconds":cached as f64*seconds,
            "percent":cached*100/total,
            "fullyCached":cached==total,
            "bytes":bytes,
        }))
    }
}
