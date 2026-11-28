\set ON_ERROR_STOP on
\getenv workflow_password WORKFLOW_DB_PASSWORD
\getenv issuance_password ISSUANCE_DB_PASSWORD
\getenv verification_password VERIFICATION_DB_PASSWORD

CREATE ROLE workflow_app LOGIN PASSWORD :'workflow_password';
CREATE ROLE issuance_app LOGIN PASSWORD :'issuance_password';
CREATE ROLE verification_app LOGIN PASSWORD :'verification_password';

CREATE DATABASE workflow_db OWNER workflow_app;
CREATE DATABASE issuance_db OWNER issuance_app;
CREATE DATABASE verification_db OWNER verification_app;

REVOKE CONNECT ON DATABASE workflow_db FROM PUBLIC;
REVOKE CONNECT ON DATABASE issuance_db FROM PUBLIC;
REVOKE CONNECT ON DATABASE verification_db FROM PUBLIC;
