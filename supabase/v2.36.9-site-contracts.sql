BEGIN;
-- Commercial metadata is deliberately isolated from sites and player authorization.
CREATE TABLE IF NOT EXISTS public.site_contracts (
 site_id uuid PRIMARY KEY REFERENCES public.sites(id) ON DELETE CASCADE,
 region text NOT NULL DEFAULT '' CHECK (char_length(region)<=100),
 address text NOT NULL DEFAULT '' CHECK (char_length(address)<=300),
 contract_type text NOT NULL DEFAULT 'unregistered' CHECK (contract_type IN ('unregistered','monthly','annual','free','trial')),
 starts_on date, ends_on date,
 monthly_fee integer CHECK (monthly_fee BETWEEN 0 AND 2000000000),
 contracted_tvs integer CHECK (contracted_tvs BETWEEN 0 AND 100000),
 contact_name text NOT NULL DEFAULT '' CHECK (char_length(contact_name)<=100),
 contact_phone text NOT NULL DEFAULT '' CHECK (char_length(contact_phone)<=100),
 memo text NOT NULL DEFAULT '' CHECK (char_length(memo)<=2000),
 revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK (starts_on IS NULL OR ends_on IS NULL OR starts_on<=ends_on),
 CHECK (contract_type='unregistered' OR (starts_on IS NOT NULL AND ends_on IS NOT NULL))
);
ALTER TABLE public.site_contracts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.site_contracts FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.site_contracts TO anon,authenticated;
DROP POLICY IF EXISTS site_contracts_admin_read ON public.site_contracts;
CREATE POLICY site_contracts_admin_read ON public.site_contracts FOR SELECT TO anon,authenticated USING (public.is_admin());

CREATE OR REPLACE FUNCTION public.admin_save_site_contract(p_site uuid,p_revision integer,p_data jsonb)
RETURNS public.site_contracts LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE current_revision integer; result public.site_contracts;
BEGIN
 IF NOT coalesce(public.is_admin(),false) THEN RAISE EXCEPTION 'ADMIN_REQUIRED' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM public.sites WHERE id=p_site FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'SITE_NOT_FOUND'; END IF;
 SELECT revision INTO current_revision FROM public.site_contracts WHERE site_id=p_site;
 IF p_revision IS DISTINCT FROM coalesce(current_revision,0) THEN RAISE EXCEPTION 'CONTRACT_CONFLICT'; END IF;
 IF jsonb_typeof(p_data) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'INVALID_CONTRACT'; END IF;
 INSERT INTO public.site_contracts(site_id,region,address,contract_type,starts_on,ends_on,monthly_fee,contracted_tvs,contact_name,contact_phone,memo,revision)
 VALUES(p_site,coalesce(p_data->>'region',''),coalesce(p_data->>'address',''),coalesce(p_data->>'contract_type','unregistered'),
 nullif(p_data->>'starts_on','')::date,nullif(p_data->>'ends_on','')::date,nullif(p_data->>'monthly_fee','')::integer,nullif(p_data->>'contracted_tvs','')::integer,
 coalesce(p_data->>'contact_name',''),coalesce(p_data->>'contact_phone',''),coalesce(p_data->>'memo',''),coalesce(current_revision,0)+1)
 ON CONFLICT(site_id) DO UPDATE SET region=excluded.region,address=excluded.address,contract_type=excluded.contract_type,starts_on=excluded.starts_on,ends_on=excluded.ends_on,monthly_fee=excluded.monthly_fee,contracted_tvs=excluded.contracted_tvs,contact_name=excluded.contact_name,contact_phone=excluded.contact_phone,memo=excluded.memo,revision=excluded.revision,updated_at=clock_timestamp()
 RETURNING * INTO result;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.admin_save_site_contract(uuid,integer,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_save_site_contract(uuid,integer,jsonb) TO anon,authenticated;
INSERT INTO public.schema_version(version,applied_at) VALUES('2.36.9-site-contracts',clock_timestamp()) ON CONFLICT(version) DO UPDATE SET applied_at=excluded.applied_at;
NOTIFY pgrst,'reload schema';
COMMIT;
