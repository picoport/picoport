use std::process::Command;

#[test]
fn both_binaries_prefer_explicit_picoport_settings() -> std::io::Result<()> {
    let profile = tempfile::tempdir()?;
    for binary in [env!("CARGO_BIN_EXE_picoport"), env!("CARGO_BIN_EXE_xpo")] {
        let run = || {
            let mut command = Command::new(binary);
            command
                .env_clear()
                .env("XPO_SERVER", "http://127.0.0.1:8787")
                .env("XPO_CONFIG_DIR", profile.path())
                .env("XPO_TOKEN", "old-token")
                .env("XPO_PASSWORD", "old-password");
            command
        };
        let help = run().env("PICOPORT_SERVER", "").arg("--help").output()?;
        assert!(help.status.success());
        assert!(String::from_utf8_lossy(&help.stdout).contains("PICOPORT_SERVER"));

        assert!(run().arg("logout").output()?.status.success());
        let new = run()
            .env("XPO_SERVER", "")
            .env("XPO_CONFIG_DIR", "")
            .env("PICOPORT_SERVER", "https://picoport.example")
            .env("PICOPORT_CONFIG_DIR", profile.path())
            .arg("logout")
            .output()?;
        assert!(new.status.success());

        for (setting, args, expected) in [
            (
                "PICOPORT_SERVER",
                &["logout"][..],
                "invalid PICOPORT_SERVER",
            ),
            ("PICOPORT_CONFIG_DIR", &["logout"], "cannot be empty"),
            (
                "PICOPORT_TOKEN",
                &["whoami"],
                "expected a nonempty ASCII token",
            ),
            (
                "PICOPORT_PASSWORD",
                &["http", "8080", "--password"],
                "visitor password cannot be empty",
            ),
        ] {
            let result = run().env(setting, "").args(args).output()?;
            assert!(!result.status.success());
            let error = String::from_utf8_lossy(&result.stderr);
            assert!(error.contains(expected), "{setting}: {error}");
            assert!(!error.contains("old-token") && !error.contains("old-password"));
        }
    }
    Ok(())
}
