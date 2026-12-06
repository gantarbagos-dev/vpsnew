# Security Specification: MigSock Central Username & Device Lock

## 1. Data Invariants
1. **Master Admin Authority**: Only the verified owner account (`gantarbagos30@gmail.com` with `email_verified == true`) or an entry in `/admins/{uid}` can create/update/delete `/lock_config/*`, `/lock_users/*`, list collections, or approve/block/delete `/lock_devices/*`.
2. **Immutable Owner Username**: The `gan` user record in `/lock_users/gan` must never be disabled (`enabled == true`) or deleted.
3. **No Open Collection Listing**: Unauthenticated/non-admin clients can never list `/lock_users`, `/lock_devices`, or `/lock_config` to scrape usernames or device IDs.
4. **Device Registration Integrity**: Unauthenticated clients may only `create` a `/lock_devices/{deviceId}` document if `status == 'pending'`, `boundUsername == ''`, `approvedByUid == ''`, `deviceId == pathDeviceId`, and `createdAt == updatedAt == request.time`. They cannot self-approve, overwrite existing records, or bind usernames.
5. **Strict Key & Size Boundaries**: Every write validates exact keys (`hasAll` + `hasOnly`), string length bounds, regex IDs (`^[a-z0-9._-]{2,32}$` for usernames, `^[a-z0-9_-]{8,64}$` for device IDs), and server timestamps (`request.time`).

## 2. Dirty Dozen Attack Payloads (Expected: PERMISSION_DENIED)
1. **Self-Approval Create**: Client creates `/lock_devices/apk-12345678` with `status: "approved"`.
2. **Shadow Field Injection**: Client creates `/lock_devices/apk-12345678` with extra field `isAdmin: true`.
3. **ID Mismatch Poisoning**: Client creates `/lock_devices/apk-12345678` with body `deviceId: "apk-99999999"`.
4. **Timestamp Spoofing**: Client creates `/lock_devices/apk-12345678` with forged past/future `createdAt`.
5. **Privilege Escalation on Device Update**: Non-admin tries to `update` `/lock_devices/apk-12345678` from `pending` to `approved`.
6. **Device Deletion by Non-Admin**: Non-admin tries to `delete` `/lock_devices/apk-12345678` to reset a `blocked` status.
7. **Unauthorized Collection Scrape**: Non-admin runs `list` on `/lock_devices` or `/lock_users`.
8. **User Allowlist Tampering**: Non-admin creates or updates `/lock_users/hacker` with `enabled: true`.
9. **Owner Lockout**: Admin attempts to update `/lock_users/gan` with `enabled: false` or delete `/lock_users/gan`.
10. **Unverified Admin Email Spoof**: Signed-in user with `email: "gantarbagos30@gmail.com"` and `email_verified: false` tries to approve a device.
11. **Oversized Label DoS**: Client creates `/lock_devices/apk-12345678` with a 10KB `label` string (`> 120` chars).
12. **Admin Self-Registration**: Attacker tries to create `/admins/{theirUid}`.
