mod api;
mod args;
mod config;
mod proxy;
mod tunnel;

use anyhow::Result;
use api::Api;
use args::{Cli, Command};
use clap::Parser;
use config::{Config, bearer};

#[tokio::main]
pub async fn run() -> Result<()> {
    let command = Cli::parse().command;
    let config = Config::load()?;
    let authorization = || bearer(&config.token(false)?);
    let api = || Api::new(&config.server, authorization()?);
    match command {
        Command::Http(options) => {
            tunnel::run(&config.server, authorization()?, options, false).await?
        }
        Command::Https(options) => {
            tunnel::run(&config.server, authorization()?, options, true).await?
        }
        Command::Login => {
            let token = config.token(true)?;
            let user = Api::new(&config.server, bearer(&token)?)?.whoami().await?;
            config.save(Some(token))?;
            println!("Logged in as {user}");
        }
        Command::Logout => {
            config.save(None)?;
            eprintln!("Stored token removed. Environment tokens and active tunnels remain valid.");
        }
        Command::Whoami => println!("{}", api()?.whoami().await?),
        Command::List => {
            for session in api()?.list().await? {
                println!(
                    "{}\t{}",
                    session.name.escape_default(),
                    session.url.escape_default()
                );
            }
        }
        Command::Stats { name } => {
            println!("{}", serde_json::to_string(&api()?.stats(&name).await?)?);
        }
        Command::Stop { name, .. } => {
            let count = api()?.stop(name.as_deref()).await?;
            println!("Stopped {count} session(s)");
        }
    }
    Ok(())
}
