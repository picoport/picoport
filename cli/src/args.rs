use clap::{Args, Parser, Subcommand};

#[derive(Parser)]
#[command(
    version,
    about,
    after_help = "Use PICOPORT_SERVER to select the control origin and PICOPORT_TOKEN to supply credentials without saving them."
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand)]
pub enum Command {
    /// Share a local HTTP service
    Http(Tunnel),
    /// Share a local HTTPS service with a trusted certificate for 127.0.0.1
    Https(Tunnel),
    /// Verify and save a personal token from PICOPORT_TOKEN, stdin or a masked prompt
    Login,
    /// Forget the stored token for this server (does not revoke tokens)
    Logout,
    /// Show the authenticated account
    Whoami,
    /// List this account's active sessions on all machines
    List,
    /// Print aggregate metrics for an active tunnel as JSON
    Stats {
        #[arg(value_parser = name)]
        name: String,
    },
    /// Stop a named session, or all sessions owned by this account
    Stop {
        /// Name of the active tunnel to disconnect
        #[arg(required_unless_present = "all", conflicts_with = "all", value_parser = name)]
        name: Option<String>,
        /// Disconnect all your tunnels, including those on other machines
        #[arg(long)]
        all: bool,
    },
}

#[derive(Args)]
pub struct Tunnel {
    /// Local TCP port on 127.0.0.1
    #[arg(value_parser = clap::value_parser!(u16).range(1..))]
    pub port: u16,
    /// Reusable name (1–40 lowercase letters, digits or internal hyphens)
    #[arg(long, value_parser = name)]
    pub name: Option<String>,
    /// Expire automatically after 1 second to 7 days, e.g. 30m or 2h
    #[arg(long, value_parser = ttl, value_name = "DURATION")]
    pub ttl: Option<u64>,
    /// Require visitor login. Set PICOPORT_PASSWORD or enter it when prompted
    #[arg(long)]
    pub password: bool,
    /// Print request summaries on stderr
    #[arg(long)]
    pub inspect: bool,
    /// Parallel relay connections for this tunnel (1–8, requires relay support)
    #[arg(long, default_value_t = 1, value_parser = clap::value_parser!(u8).range(1..=8))]
    pub connections: u8,
}

fn name(input: &str) -> Result<String, String> {
    if (1..=40).contains(&input.len())
        && !input.starts_with('-')
        && !input.ends_with('-')
        && input
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
    {
        Ok(input.to_owned())
    } else {
        Err("expected 1–40 lowercase ASCII letters, digits or internal hyphens".into())
    }
}

fn ttl(input: &str) -> Result<u64, String> {
    let duration = if let Ok(seconds) = input.parse::<u64>() {
        std::time::Duration::from_secs(seconds)
    } else {
        humantime::parse_duration(input).map_err(|e| e.to_string())?
    };
    if duration.subsec_nanos() != 0 || !(1..=604800).contains(&duration.as_secs()) {
        return Err("expected a whole number of seconds between 1s and 7d".into());
    }
    Ok(duration.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_tunnel_arguments() {
        let args =
            Cli::try_parse_from(["picoport", "http", "8080", "--name", "a-1", "--ttl", "2h"])
                .unwrap();
        let Command::Http(tunnel) = args.command else {
            panic!()
        };
        assert_eq!(tunnel.name.as_deref(), Some("a-1"));
        assert_eq!(tunnel.ttl, Some(7200));
        assert_eq!(tunnel.connections, 1);
        for n in ["1", "2", "8"] {
            assert!(Cli::try_parse_from(["picoport", "http", "80", "--connections", n]).is_ok());
        }
        for n in ["0", "9", "257"] {
            assert!(Cli::try_parse_from(["picoport", "https", "443", "--connections", n]).is_err());
        }
        assert!(Cli::try_parse_from(["picoport", "https", "0"]).is_err());
        assert!(Cli::try_parse_from(["picoport", "http", "65536"]).is_err());
        for invalid in ["", "-abc", "ABC", "x-", "a.b", "a/b", "é", &"x".repeat(41)] {
            assert!(name(invalid).is_err());
        }
        assert_eq!(ttl("604800").unwrap(), 604800);
        for invalid in ["0s", "1.5s", "8d", "week"] {
            assert!(ttl(invalid).is_err());
        }
    }

    #[test]
    fn stop_requires_explicit_target() {
        assert!(Cli::try_parse_from(["picoport", "stop"]).is_err());
        assert!(Cli::try_parse_from(["picoport", "stop", "player", "--all"]).is_err());
        assert!(Cli::try_parse_from(["picoport", "stop", "player"]).is_ok());
        assert!(Cli::try_parse_from(["picoport", "stop", "--all"]).is_ok());
    }

    #[test]
    fn stats_requires_one_valid_tunnel_name() {
        assert!(Cli::try_parse_from(["picoport", "stats"]).is_err());
        assert!(Cli::try_parse_from(["picoport", "stats", "../metrics"]).is_err());
        assert!(Cli::try_parse_from(["xpo", "stats", "demo-1"]).is_ok());
    }
}
