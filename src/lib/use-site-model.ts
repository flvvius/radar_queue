import { useEffect, useState } from 'react';
import { getLoadedSiteModel, loadSiteModel, type SiteModel } from './site-model';

/** The real site model, or null while it loads (or if it failed: maps then draw markers only). */
export function useSiteModel(): SiteModel | null {
  const [site, setSite] = useState<SiteModel | null>(() => getLoadedSiteModel());
  useEffect(() => {
    if (site) return;
    let live = true;
    loadSiteModel()
      .then((m) => live && setSite(m))
      .catch((err) => console.warn('Site map unavailable; showing markers only', err));
    return () => {
      live = false;
    };
  }, [site]);
  return site;
}
