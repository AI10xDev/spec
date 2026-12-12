use std::collections::HashMap;

pub fn from_env() -> Result<HashMap<String, String>, &'static str> {
    // Read without mutating the environment: the runtime is already multithreaded.
    // Reuse the session agent's dotenv unless Spec explicitly selects its own.
    let selected = ["SPEC_AI_ENV_FILE", "KIBI_ENV_FILE"]
        .into_iter()
        .find_map(|name| std::env::var_os(name).map(|path| (name, path)));
    let file = match selected {
        Some((name, path)) => dotenvy::from_path_iter(path).map_err(|_| match name {
            "SPEC_AI_ENV_FILE" => "Could not read SPEC_AI_ENV_FILE",
            _ => "Could not read KIBI_ENV_FILE",
        })?,
        None => match dotenvy::from_filename_iter(".env") {
            Ok(file) => file,
            Err(dotenvy::Error::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(HashMap::new());
            }
            Err(_) => return Err("Could not read AI settings from .env"),
        },
    };
    file.collect::<Result<HashMap<_, _>, _>>()
        // Parser errors can include a source line containing credentials.
        .map_err(|_| "Invalid AI settings file; check dotenv syntax")
}
