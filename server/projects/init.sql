CREATE TABLE projects (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    description text NOT NULL DEFAULT '',
    status text NOT NULL,
    members integer NOT NULL DEFAULT 0 CHECK (members >= 0)
);

INSERT INTO projects (id, name, description, status, members)
VALUES (
    '00000000-0000-4000-8000-000000000001',
    'Демонстрационный проект',
    'Проект для проверки GraphQL API',
    'active',
    2
);
