# Biller Catalog module

**Responsibility:** billers, services, required input fields, active/disabled state. Admin-managed configuration that the rest of the system reads.

**Owns tables:** `biller`, `service`, `service_input_field`.

**Public interface:** `listBillers`, `getService`, `createBiller`, `updateBiller`, `disableBiller`, `createService`, `updateService` (contracts §2). All writes are ADMIN-only and audited.

**Key rules:** customers only ever see ACTIVE billers/services; a service’s input fields define what inquiries/payments must provide (e.g. `meter_number`, `phone_number`); disabling is a status change, never a delete (history must survive).

**API:** `/billers`, `/services/*` (see `docs/openapi.yaml`).

**Tests:** integration CRUD + disable behaviour; hard case #8 uses this module’s data (new biller needs only catalog rows + a new adapter).
