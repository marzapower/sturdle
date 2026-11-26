-- For each cron job, the last occurrence the engines have seen. It is what lets an engine that was
-- not running when an occurrence came due tell that it is still to be fired, and advancing it is
-- how one instance claims that occurrence.

CREATE TABLE "{{schema}}".cron_state (
    code VARCHAR(255) NOT NULL PRIMARY KEY,
    last_occurrence TIMESTAMPTZ(3) NOT NULL,
    updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT now()
);
