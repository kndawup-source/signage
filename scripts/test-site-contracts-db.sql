-- Synthetic fixtures only; rolled back.
BEGIN;
SET LOCAL search_path=public,extensions;
DO $$
DECLARE aid bigint; sid uuid; staffid bigint; tok text:=encode(gen_random_bytes(32),'hex'); st text:=encode(gen_random_bytes(32),'hex'); p text; result jsonb;
BEGIN
 SELECT id INTO aid FROM pin_accounts WHERE role='admin' AND enabled LIMIT 1;
 INSERT INTO pin_sessions(account_id,token_hash,expires_at) VALUES(aid,digest(tok,'sha256'),now()+interval '1 hour');
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',tok)::text,true);
 LOOP
 p:=lpad(floor(random()*1000000)::integer::text,6,'0');
 EXIT WHEN NOT EXISTS(SELECT 1 FROM pin_accounts WHERE enabled AND crypt(p,pin_hash)=pin_hash);
 END LOOP;
 result:=admin_onboard_site('QA contract','qa_contract_'||encode(gen_random_bytes(5),'hex'),p,'QA',0);
 sid:=(result#>>'{site,id}')::uuid;
 SELECT id INTO staffid FROM pin_accounts WHERE role='staff' AND site_id=sid;
 INSERT INTO pin_sessions(account_id,token_hash,expires_at) VALUES(staffid,digest(st,'sha256'),now()+interval '1 hour');
 PERFORM set_config('qa.contract_site',sid::text,true);
 PERFORM set_config('qa.contract_admin',tok,true);
 PERFORM set_config('qa.contract_staff',st,true);
END $$;
SET LOCAL ROLE anon;
DO $$
DECLARE sid uuid:=current_setting('qa.contract_site')::uuid; c public.site_contracts;
 payload jsonb:='{"contract_type":"annual","starts_on":"2026-01-01","ends_on":"2026-12-31","monthly_fee":"100000"}';
BEGIN
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',current_setting('qa.contract_admin'))::text,true);
 c:=public.admin_save_site_contract(sid,0,payload);
 IF c.revision<>1 OR c.monthly_fee<>100000 THEN RAISE EXCEPTION 'Save failed'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.site_contracts WHERE site_id=sid) THEN RAISE EXCEPTION 'Admin read failed'; END IF;
 BEGIN
 PERFORM public.admin_save_site_contract(sid,0,payload);
 RAISE EXCEPTION 'Stale revision accepted';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'CONTRACT_CONFLICT' THEN RAISE; END IF;
 END;
 BEGIN
 PERFORM public.admin_save_site_contract(sid,1,payload||'{"ends_on":"2025-01-01"}'::jsonb);
 RAISE EXCEPTION 'Invalid date accepted';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',current_setting('qa.contract_staff'))::text,true);
 IF EXISTS(SELECT 1 FROM public.site_contracts WHERE site_id=sid) THEN RAISE EXCEPTION 'Staff read leakage'; END IF;
 BEGIN
 PERFORM public.admin_save_site_contract(sid,1,payload);
 RAISE EXCEPTION 'Staff write allowed';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
END $$;
SELECT 'PASS: contract save, stale revision, date validation and staff isolation';
ROLLBACK;
