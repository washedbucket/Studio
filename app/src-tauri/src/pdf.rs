//! The PDF app's commands; the work is in cascade-studio-office.

pub use office::{PageRef, PdfInfo};

pub fn pdf_info(path: String) -> Result<PdfInfo, String> {
    office::pdf_info(path)
}

pub fn pdf_text(path: String) -> Result<Vec<String>, String> {
    office::pdf_text(path)
}

pub fn pdf_assemble(pages: Vec<PageRef>, out: String) -> Result<usize, String> {
    office::pdf_assemble(pages, out)
}

pub fn pdf_from_images(paths: Vec<String>, out: String) -> Result<usize, String> {
    office::pdf_from_images(paths, out)
}

/// This module's commands, by the names the frontend calls.
pub(crate) fn lwlaf_commands(builder: lwlaf::Builder) -> lwlaf::Builder {
    use lwlaf::host;
    let builder = builder.command("pdf_info", |args, _app| host::reply(pdf_info(host::arg::<String>(&args, "path")?)));
    let builder = builder.command("pdf_text", |args, _app| host::reply(pdf_text(host::arg::<String>(&args, "path")?)));
    let builder = builder.command("pdf_assemble", |args, _app| {
        host::reply(pdf_assemble(host::arg::<Vec<PageRef>>(&args, "pages")?, host::arg::<String>(&args, "out")?))
    });

    builder.command("pdf_from_images", |args, _app| {
        host::reply(pdf_from_images(host::arg::<Vec<String>>(&args, "paths")?, host::arg::<String>(&args, "out")?))
    })
}
