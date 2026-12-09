use std::error::Error;

pub fn version() -> Result<String, Box<dyn Error>> {
    let manifest: serde_json::Value = serde_json::from_str(include_str!("../package.json"))?;
    Ok(manifest["version"]
        .as_str()
        .ok_or("Missing version.")?
        .to_owned())
}
