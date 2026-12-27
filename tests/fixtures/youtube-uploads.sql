CREATE TABLE uploads (
  content_id TEXT,
  digest TEXT,
  status TEXT,
  video_id TEXT,
  url TEXT
);

INSERT INTO uploads (content_id, digest, status, video_id, url) VALUES (
  'FIXTURE-YT-001',
  'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  'uploaded',
  'fixture-video-id',
  'SENSITIVE-RESUME-URL-MUST-NOT-LEAK'
);
