CREATE TABLE IF NOT EXISTS project_members (
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    user_id uuid NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    role text NOT NULL CHECK (role IN ('OWNER', 'MEMBER')),
    PRIMARY KEY (project_id, user_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS project_members_one_owner_idx
    ON project_members (project_id) WHERE role = 'OWNER';

CREATE INDEX IF NOT EXISTS project_members_user_idx
    ON project_members (user_id);

-- Проекты с первого и второго этапов закрепляем за демонстрационным руководителем.
INSERT INTO project_members (project_id, user_id, name, email, role)
SELECT p.id, '00000000-0000-4000-8000-000000000101', 'Руководитель', 'lead@taskflow.test', 'OWNER'
FROM projects AS p
WHERE NOT EXISTS (SELECT 1 FROM project_members AS m WHERE m.project_id = p.id AND m.role = 'OWNER')
ON CONFLICT DO NOTHING;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assignee_id uuid;
