-- Garde commune : refuse toute étape d'écriture si ro_10_identify.sql n'a pas validé l'identité dans la MÊME session psql.
\if :{?identity_ok}
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO_IDENTITY_REQUIRED : charger d''abord ro_10_identify.sql (-f ro_10_identify.sql -f …). STOP.'; END $e$;
\endif
\if :identity_ok
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO_IDENTITY_REQUIRED : identité non validée. STOP.'; END $e$;
\endif
