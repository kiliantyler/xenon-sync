//! What each trace step observed, for the conformance gate
//! (docs/testing.md, Conformance across configurations). Written only when
//! `XENON_CONFORMANCE_DIR` is set, and also when the trace fails part way, so
//! the gate can say which step went wrong.
use serde_json::{json, Map, Value};

/// The configuration ids in `conformance/profiles.json`.
pub fn configuration(sqlite: bool, files: &str) -> &'static str {
    match (sqlite, files) {
        (false, "database") => "postgres-database",
        (false, "filesystem") => "postgres-filesystem",
        (false, "s3") => "postgres-s3",
        (true, "database") => "sqlite-database",
        (true, "filesystem") => "sqlite-filesystem",
        (true, "s3") => "sqlite-s3",
        other => panic!("no configuration for {other:?}"),
    }
}

pub struct Record {
    configuration: &'static str,
    suite: &'static str,
    trace: String,
    observed: Map<String, Value>,
}

impl Record {
    pub fn new(configuration: &'static str, suite: &'static str, trace: &str) -> Self {
        Self {
            configuration,
            suite,
            trace: trace.to_string(),
            observed: Map::new(),
        }
    }

    pub fn step(&mut self, index: usize, value: &Value) {
        self.observed.insert(index.to_string(), value.clone());
    }
}

impl Drop for Record {
    fn drop(&mut self) {
        let Some(dir) = std::env::var_os("XENON_CONFORMANCE_DIR") else {
            return;
        };
        let dir = std::path::Path::new(&dir)
            .join(self.configuration)
            .join(self.suite);
        let body = json!({
            "schema": 1,
            "configuration": self.configuration,
            "suite": self.suite,
            "trace": self.trace,
            "observed": self.observed,
        });
        let written = std::fs::create_dir_all(&dir).and_then(|()| {
            std::fs::write(
                dir.join(format!("{}.json", uuid::Uuid::new_v4())),
                body.to_string(),
            )
        });
        // A panic here would abort a failing test; the gate reports the gap.
        if let Err(error) = written {
            eprintln!("conformance outcome not written: {error}");
        }
    }
}
