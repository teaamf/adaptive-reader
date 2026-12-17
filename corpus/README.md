# Reading corpus

Real documents for trying and testing the reader. Every file in `raw/` is stored **byte for byte as downloaded**; `manifest.json` records its source URL, retrieval date, SHA-256, licence, attribution and the import profile used.

| Id | Document | Language | Licence |
|---|---|---|---|
| `alice`, `alice-txt` | Lewis Carroll, *Alice's Adventures in Wonderland* (1865), Project Gutenberg #11, HTML and plain text | en | Public domain in the USA; Project Gutenberg License |
| `sherlock` | Arthur Conan Doyle, *The Adventures of Sherlock Holmes* (1892), Project Gutenberg #1661 | en | Public domain in the USA; Project Gutenberg License |
| `mandarim` | Eça de Queirós, *O Mandarim* (1880), Project Gutenberg #16384 | pt | Public domain in the USA; Project Gutenberg License |

## Provenance notes

- **Project Gutenberg files** were retrieved on 2026-11-18 from `gutenberg.pglaf.org`, the server of the Project Gutenberg Literary Archive Foundation, because `www.gutenberg.org` was down for maintenance (HTTP 503) that day. The files keep the Project Gutenberg header and licence. Their SHA-256 can be checked against `https://www.gutenberg.org/cache/epub/<n>/` once the main site is back.

## Import profiles

An import profile only *selects* content; it never edits it. It becomes part of the canonical document's `import` record, and layers derived from structure fingerprint it; the revision hash itself covers only the resulting text.

- Gutenberg HTML: whole `<body>`, including the Gutenberg header and licence. They appear as their own front and back chapters.

## In this distribution

The bundled library has the three Project Gutenberg books above, plus the project's own multilingual test document.
`manifest.json` also describes a PLOS ONE article page (`plos-rsvp`) that is used in development but **not
distributed here**: the publisher page contains site code and branding outside the article's CC BY 4.0 licence. The
app lists only documents whose file is present, and the tests that need that page are skipped.

## Project Gutenberg terms

- The three books are in the public domain in the USA, and their authors died more than 70 years ago (Carroll 1898,
  Conan Doyle 1930, Eça de Queirós 1900). Check the copyright laws of your own country before reusing them elsewhere.
- The files are kept **unmodified**, with the Project Gutenberg header and licence included. The Project Gutenberg
  licence allows copying and redistributing them free of charge in that form. The "Project Gutenberg" trademark may
  not be used for modified or commercial copies; these copies are neither.
- The HTML files refer to their original illustrations, but the image files are not bundled, and the reader never
  loads images or follows external links from a document (it reads text only and keeps only in-document links).
