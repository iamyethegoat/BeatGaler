BEGIN;
SET LOCAL lock_timeout = '5s';

-- Delete account (owner, 24-dec): what a deletion ends besides signing in. Until now it only removed the ways in (sessions, password,
-- providers) and left the tombstone: the public face stayed up and a paid subscription kept charging.
-- identity-account-auth.deleteAccount calls account_close in the transaction that writes the tombstone, so it all happens or none does.
--
-- Never touched here: stored files. Their map stays whole for a later, separately authorized clean-up: every message of a deleted account is
-- in catalog_media_objects, catalog_prefix_packs, catalog_profile_images and catalog_operation_parts under a user_id of account_tombstones,
-- and 0027 forbids deleting a native library. catalog_account_deletions (the physical deletion of 0027) stays disabled.
-- Payments, beats' metadata, the e-mail and the username also stay (the e-mail and the username keep the deleted account from coming back).

-- Queues the immediate cancellation of a deleted account's subscription; the billing worker applies it (billing-lifecycle.js) and, for a
-- deleted account, retries until the provider accepts. Billing also calls it after each event it applies, so a purchase confirmed after
-- the deletion (a checkout left open, a late webhook) is canceled too. Does nothing for a living account. → subscriptions queued now
CREATE FUNCTION billing_stop_deleted_account(p_user text) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  -- A deletion and a billing event at the same time take turns here, so the later one always sees what the other wrote.
  PERFORM 1 FROM users WHERE id = p_user FOR SHARE;
  INSERT INTO billing_provider_actions(id, user_id, provider, provider_environment, action_type, provider_subscription_id, idempotency_key, state)
    SELECT 'account-delete:' || k.key, s.user_id, s.provider, s.provider_environment, 'REVOKE_SUBSCRIPTION', s.provider_subscription_id,
      'account-delete:' || k.key, 'PENDING'
    FROM billing_subscription_state s
      CROSS JOIN LATERAL (SELECT s.provider || ':' || s.provider_environment || ':' || s.provider_subscription_id AS key) k
    WHERE s.user_id = p_user AND k.key IS NOT NULL AND (s.ended_at IS NULL OR s.ended_at > now())
      AND EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = p_user)
  -- One that a refund already asked for and gave up on starts again.
  ON CONFLICT (provider, provider_environment, action_type, provider_subscription_id) DO UPDATE
    SET state = 'PENDING', attempt_count = 0, next_attempt_at = NULL, last_error_code = NULL, updated_at = now()
    WHERE billing_provider_actions.state = 'FAILED' AND billing_provider_actions.next_attempt_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- The caller holds the account's row and already wrote its tombstone. Idempotent. Order of locks: library, social, Inboxes.
CREATE FUNCTION account_close(p_user text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM account_tombstones WHERE user_id = p_user) THEN
    RAISE EXCEPTION 'account_close needs the tombstone of the account' USING ERRCODE = '23514';
  END IF;

  -- A new epoch: a change already on its way (a new link, publishing a beat) carries the old one and is refused when it gets the lock.
  UPDATE catalog_libraries SET authority_epoch = authority_epoch + 1, updated_at = now() WHERE user_id = p_user;

  -- Same lock as every social command (social/graph.js), so nobody becomes a friend of an account that is closing.
  PERFORM pg_advisory_xact_lock(hashtextextended('social-user:' || p_user, 0));
  -- Shared editing, both as owner and as guest; closing a grant revokes its door (0091).
  UPDATE catalog_cowork SET state = 'CLOSED', reason = 'ACCOUNT_DELETED', closed_by = 'system', closed_at = now(), version = version + 1
    WHERE state <> 'CLOSED' AND (user_id = p_user OR guest_id = p_user);
  DELETE FROM social_friendships WHERE user_a = p_user OR user_b = p_user;
  DELETE FROM social_friend_requests WHERE from_user_id = p_user OR to_user_id = p_user;
  DELETE FROM social_blocks WHERE blocker_id = p_user OR blocked_id = p_user;
  DELETE FROM social_status WHERE user_id = p_user;
  -- Its notices in other people's Inboxes, and its own Inbox.
  PERFORM 1 FROM social_inbox_state i WHERE i.user_id = p_user
      OR EXISTS (SELECT 1 FROM social_notifications n WHERE n.user_id = i.user_id AND n.actor_user_id = p_user)
    ORDER BY i.user_id FOR UPDATE;
  WITH gone AS (DELETE FROM social_notifications WHERE actor_user_id = p_user RETURNING user_id)
    UPDATE social_inbox_state SET version = version + 1, updated_at = now() WHERE user_id IN (SELECT user_id FROM gone);
  DELETE FROM social_inbox_state WHERE user_id = p_user;

  -- Links, packs and beats sent to friends. Without its profile nothing of the account is public (catalog/public-visibility.js).
  UPDATE access_doors SET state = 'REVOKED', revoked_at = now(), version = version + 1 WHERE owner_user_id = p_user AND state <> 'REVOKED';
  DELETE FROM catalog_public_profiles WHERE user_id = p_user;

  PERFORM billing_stop_deleted_account(p_user);
END $$;

-- Accounts deleted before this migration get the same ending.
SELECT account_close(t.user_id) FROM account_tombstones t JOIN users u ON u.id = t.user_id ORDER BY t.user_id;

COMMIT;
