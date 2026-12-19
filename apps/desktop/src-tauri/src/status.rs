//! What the tray shows and when to notify, from the daemon's run list. Pure logic: the
//! poller feeds it /api/runs and acts on what it returns.

use serde::Deserialize;
use std::collections::HashMap;

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunLite {
    pub id: String,
    pub title: String,
    pub status: String,
    #[serde(default)]
    pub status_note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Summary {
    /// Planning or running: agents are at work.
    pub active: usize,
    /// Waiting on the user: a team to review, a blocked task, a used-up budget.
    pub needs_you: usize,
}

impl Summary {
    /// The first line of the tray menu.
    pub fn label(&self) -> String {
        match (self.active, self.needs_you) {
            (0, 0) => "No jobs running".into(),
            (a, 0) => format!("{a} {} running", if a == 1 { "job" } else { "jobs" }),
            (0, n) => format!("{n} {} you", if n == 1 { "job needs" } else { "jobs need" }),
            (a, n) => format!("{a} running, {n} {} you", if n == 1 { "needs" } else { "need" }),
        }
    }
}

fn note(r: &RunLite) -> &str {
    r.status_note.as_deref().unwrap_or("")
}

pub fn is_active(r: &RunLite) -> bool {
    matches!(r.status.as_str(), "planning" | "running")
}

/// The run can't go on without the user. A pause the user asked for is not "needs you".
pub fn needs_you(r: &RunLite) -> bool {
    match r.status.as_str() {
        "draft" => true,
        "paused" => !(note(r).starts_with("Paused by you") || note(r).starts_with("Pausing")),
        "stopped" => note(r).starts_with("Used all"),
        _ => false,
    }
}

pub fn summarize(runs: &[RunLite]) -> Summary {
    Summary {
        active: runs.iter().filter(|r| is_active(r)).count(),
        needs_you: runs.iter().filter(|r| needs_you(r)).count(),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Notice {
    pub run_id: String,
    pub title: String,
    pub body: String,
}

fn clip(s: &str, n: usize) -> String {
    let t: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.chars().count() <= n {
        t
    } else {
        format!("{}…", t.chars().take(n - 1).collect::<String>().trim_end())
    }
}

/// What changed since the last look that the user should hear about. `prev` maps run id to
/// (status, needs you). A run seen for the first time counts as new only after the first poll
/// (`seeded`), so opening the app never replays old news.
pub fn notices(prev: &HashMap<String, (String, bool)>, seeded: bool, now: &[RunLite]) -> Vec<Notice> {
    let mut out = vec![];
    if !seeded {
        return out;
    }
    for r in now {
        let need = needs_you(r);
        let before = prev.get(&r.id);
        let changed = match before {
            Some((s, n)) => s != &r.status || *n != need,
            None => true,
        };
        if !changed {
            continue;
        }
        let name = clip(&r.title, 60);
        let n = match r.status.as_str() {
            "draft" => Some(Notice { run_id: r.id.clone(), title: "Your team is ready".into(), body: format!("{name}: review the team, then start the run.") }),
            "done" => Some(Notice { run_id: r.id.clone(), title: format!("{name} is done"), body: "Every task on the board is done.".into() }),
            "failed" => Some(Notice { run_id: r.id.clone(), title: format!("{name} failed"), body: clip(note(r), 140) }),
            _ if need && !before.map(|b| b.1).unwrap_or(false) => Some(Notice { run_id: r.id.clone(), title: format!("{name} needs you"), body: clip(note(r), 140) }),
            _ => None,
        };
        out.extend(n);
    }
    out
}

pub fn snapshot(runs: &[RunLite]) -> HashMap<String, (String, bool)> {
    runs.iter().map(|r| (r.id.clone(), (r.status.clone(), needs_you(r)))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(id: &str, status: &str, note: Option<&str>) -> RunLite {
        RunLite { id: id.into(), title: format!("Job {id}"), status: status.into(), status_note: note.map(Into::into) }
    }

    #[test]
    fn parses_the_daemon_run_list() {
        let json = r#"[{"id":"r1","title":"A page","task":"x","status":"running","statusNote":null,"providerId":"mock"}]"#;
        let runs: Vec<RunLite> = serde_json::from_str(json).unwrap();
        assert_eq!(runs, vec![run_titled("r1", "A page", "running", None)]);
    }

    fn run_titled(id: &str, title: &str, status: &str, note: Option<&str>) -> RunLite {
        RunLite { title: title.into(), ..run(id, status, note) }
    }

    #[test]
    fn needs_you_is_only_what_waits_on_the_user() {
        assert!(needs_you(&run("a", "draft", Some("Review the team, then start the run."))));
        assert!(needs_you(&run("a", "paused", Some("Waiting for you: T3 is blocked."))));
        assert!(needs_you(&run("a", "stopped", Some("Used all 24 turns in the budget. Continue to give it more."))));
        assert!(!needs_you(&run("a", "paused", Some("Paused by you. Nobody is working; resume when ready."))));
        assert!(!needs_you(&run("a", "paused", Some("Pausing. Agents finish their current step first."))));
        assert!(!needs_you(&run("a", "stopped", Some("Stopped by you."))));
        assert!(!needs_you(&run("a", "running", None)));
        assert!(!needs_you(&run("a", "done", None)));
    }

    #[test]
    fn summary_and_tray_label() {
        assert_eq!(summarize(&[]).label(), "No jobs running");
        let s = summarize(&[run("a", "running", None), run("b", "planning", None), run("c", "done", None)]);
        assert_eq!(s, Summary { active: 2, needs_you: 0 });
        assert_eq!(s.label(), "2 jobs running");
        assert_eq!(summarize(&[run("a", "draft", None)]).label(), "1 job needs you");
        assert_eq!(summarize(&[run("a", "running", None), run("b", "draft", None), run("c", "draft", None)]).label(), "1 running, 2 need you");
    }

    #[test]
    fn the_first_poll_never_notifies() {
        let now = [run("a", "done", None), run("b", "draft", None)];
        assert!(notices(&HashMap::new(), false, &now).is_empty());
    }

    #[test]
    fn notifies_on_review_needs_you_done_and_failed_once_each() {
        let mut prev = snapshot(&[run("a", "planning", None), run("b", "running", None), run("c", "running", None), run("d", "planning", None)]);
        let now = [
            run("a", "draft", Some("Review the team, then start the run.")),
            run("b", "paused", Some("Waiting for you: T2 is blocked.")),
            run("c", "done", Some("Every task on the board is done.")),
            run("d", "failed", Some("Planning failed: Claude Code is not signed in.")),
        ];
        let n = notices(&prev, true, &now);
        assert_eq!(n.iter().map(|x| x.title.as_str()).collect::<Vec<_>>(), vec!["Your team is ready", "Job b needs you", "Job c is done", "Job d failed"]);
        assert_eq!(n[1].body, "Waiting for you: T2 is blocked.");
        prev = snapshot(&now);
        assert!(notices(&prev, true, &now).is_empty(), "no repeats");
    }

    #[test]
    fn quiet_transitions_stay_quiet() {
        let prev = snapshot(&[run("a", "running", None), run("b", "draft", None)]);
        let now = [run("a", "paused", Some("Paused by you. Nobody is working; resume when ready.")), run("b", "running", None)];
        assert!(notices(&prev, true, &now).is_empty());
    }

    #[test]
    fn a_new_run_after_the_first_poll_counts() {
        let n = notices(&HashMap::new(), true, &[run("z", "draft", None)]);
        assert_eq!(n.len(), 1);
        assert!(notices(&HashMap::new(), true, &[run("z", "planning", None)]).is_empty());
    }

    #[test]
    fn long_titles_and_notes_are_clipped() {
        let long = "word ".repeat(40);
        let prev = snapshot(&[run_titled("a", &long, "running", None)]);
        let n = notices(&prev, true, &[run_titled("a", &long, "failed", Some(&long))]);
        assert!(n[0].title.chars().count() <= 67);
        assert!(n[0].title.contains('…'));
        assert!(n[0].body.chars().count() <= 140);
    }
}
