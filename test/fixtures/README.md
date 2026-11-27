# Feed regression fixtures

`ploum-like.atom.xml` is original synthetic test data created for this project.
It does not contain article text, titles, author information, or images copied
from Ploum or any other publisher. Its `.example` URLs are reserved examples.
The fixture is distributed under the repository's LICENSE.

The document models the Atom structure needed for the Ploum regression:
- ten historical French-language entries, newest first;
- Atom authors, alternate links, IDs, published and updated timestamps;
- complete, distinct HTML bodies including accents, entities, literal markup,
  lists, tables, links, images, and identifiable final paragraphs;
- enough body text to detect summary substitution or truncation.

The feed and import tests independently decode and compare all ten complete
bodies, then verify archive payloads, historical import, deduplication, read-state
and bookmark preservation. Large-entry limits are tested separately.

No live network access is required. The earlier real-feed snapshot was removed
from the project before its first commit because redistribution permission for
all included content could not be confirmed. Do not add private feeds, upstream
full-text snapshots without permission, credentials, or private archives here.
