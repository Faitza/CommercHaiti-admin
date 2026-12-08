import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { logAction } from '../lib/adminLog'
import { date, dateHeure, htg } from '../lib/format'
import { Badge, Bouton, Carte, Chargement, EnTete, Erreur, Filtres, Recherche, Tableau } from '../components/ui'

// Abonnement mensuel des boutiques (supabase/migration_abonnement.sql du
// dépôt mobile) : le vendeur déclare son paiement dans l'app, l'admin le
// confirme ici, ce qui prolonge la date de fin d'abonnement.

const MODES = { moncash: 'MonCash', natcash: 'NatCash', banque: 'Virement bancaire', especes: 'Espèces' }

const STATUTS_PAIEMENT = {
  en_attente: ['ambre', 'À vérifier'],
  confirme: ['vert', 'Confirmé'],
  refuse: ['rouge', 'Refusé'],
}

const usd = (n) => `${Number(n ?? 0).toLocaleString('fr-FR', { maximumFractionDigits: 2 })} $ US`

const JOUR = 24 * 3600 * 1000

// État d'abonnement d'une boutique, même règle que la base.
function etatAbonnement(b, param) {
  if (!b.abonnement_fin) return ['gris', 'Pas commencé', 0]
  const fin = new Date(b.abonnement_fin).getTime()
  const reste = Math.ceil((fin - Date.now()) / JOUR)
  if (reste > 7) return ['vert', 'Actif', 1]
  if (reste > 0) return ['ambre', `Finit dans ${reste} j`, 2]
  const grace = fin + (param?.jours_grace ?? 0) * JOUR
  if (grace > Date.now()) return ['ambre', 'Période de grâce', 3]
  return ['rouge', param?.masquage_auto ? 'Expiré (cachée)' : 'Expiré', 4]
}

function ajouterMois(iso, mois) {
  const base = new Date(Math.max(iso ? new Date(iso).getTime() : 0, Date.now()))
  base.setMonth(base.getMonth() + mois)
  return base.toISOString()
}

export default function Abonnements() {
  const [paiements, setPaiements] = useState(null)
  const [boutiques, setBoutiques] = useState([])
  const [param, setParam] = useState(null)
  const [form, setForm] = useState(null)
  const [filtre, setFiltre] = useState('en_attente')
  const [filtreBoutiques, setFiltreBoutiques] = useState('tous')
  const [recherche, setRecherche] = useState('')
  const [erreur, setErreur] = useState(null)
  const [message, setMessage] = useState(null)
  const [enCours, setEnCours] = useState(null)

  async function charger() {
    const [p, s, pa] = await Promise.all([
      supabase.from('paiements_abonnement').select('*').order('created_at', { ascending: false }),
      supabase.from('shops').select('id, nom, shop_code, statut_validation, abonnement_fin').order('nom'),
      supabase.from('parametres_abonnement').select('*').eq('id', 1).maybeSingle(),
    ])
    const e = p.error ?? s.error ?? pa.error
    if (e) {
      setErreur(
        e.message.includes('paiements_abonnement') || e.message.includes('parametres_abonnement') || e.message.includes('abonnement_fin')
          ? 'Les tables d\'abonnement n\'existent pas encore : exécutez migration_abonnement.sql dans Supabase.'
          : e.message,
      )
      setPaiements([])
      return
    }
    setPaiements(p.data)
    setBoutiques(s.data)
    setParam(pa.data)
    setForm(pa.data)
  }

  useEffect(() => {
    charger()
  }, [])

  const nomsBoutiques = useMemo(() => Object.fromEntries(boutiques.map((b) => [b.id, b])), [boutiques])

  async function traiter(p, confirme) {
    let note = null
    if (!confirme) {
      note = prompt('Motif du refus (le vendeur le verra) :', 'Paiement non reçu')
      if (note === null) return
    } else if (!confirm(`Confirmer ${usd(p.montant_usd)} (${p.mois} mois) pour « ${nomsBoutiques[p.shop_id]?.nom ?? 'boutique'} » ?`)) {
      return
    }
    setEnCours(p.id)
    const { error } = await supabase.rpc('traiter_paiement_abonnement', {
      p_paiement_id: p.id,
      p_confirme: confirme,
      p_note: note,
    })
    setEnCours(null)
    if (error) return setErreur(error.message)
    setErreur(null)
    await charger()
  }

  // Prolonger à la main (paiement reçu hors app, geste commercial…).
  async function prolonger(b) {
    const saisie = prompt(`Ajouter combien de mois à « ${b.nom} » ?`, '1')
    if (saisie === null) return
    const mois = parseInt(saisie, 10)
    if (!mois || mois < 1 || mois > 24) return setErreur('Nombre de mois invalide (1 à 24).')
    const fin = ajouterMois(b.abonnement_fin, mois)
    setEnCours(b.id)
    const { error } = await supabase.from('shops').update({ abonnement_fin: fin }).eq('id', b.id)
    setEnCours(null)
    if (error) return setErreur(error.message)
    await logAction('prolonger_abonnement', b.id, { nom: b.nom, mois, avant: b.abonnement_fin, apres: fin })
    setErreur(null)
    setBoutiques((l) => l.map((x) => (x.id === b.id ? { ...x, abonnement_fin: fin } : x)))
  }

  async function enregistrerParametres(e) {
    e.preventDefault()
    const valeurs = {
      prix_usd: Number(form.prix_usd),
      taux_htg: Number(form.taux_htg),
      mois_gratuits: parseInt(form.mois_gratuits, 10),
      jours_grace: parseInt(form.jours_grace, 10),
      masquage_auto: !!form.masquage_auto,
      moncash_numero: form.moncash_numero?.trim() || null,
      natcash_numero: form.natcash_numero?.trim() || null,
      banque_infos: form.banque_infos?.trim() || null,
      updated_at: new Date().toISOString(),
    }
    if (!(valeurs.taux_htg > 0) || !(valeurs.prix_usd >= 0)) return setErreur('Prix ou taux invalide.')
    setEnCours('param')
    const { error } = await supabase.from('parametres_abonnement').update(valeurs).eq('id', 1)
    setEnCours(null)
    if (error) return setErreur(error.message)
    await logAction('parametres_abonnement', null, { avant: param, apres: valeurs })
    setParam({ ...param, ...valeurs })
    setErreur(null)
    setMessage('Paramètres enregistrés.')
    setTimeout(() => setMessage(null), 3000)
  }

  const paiementsVisibles = useMemo(
    () => (paiements ?? []).filter((p) => filtre === 'tous' || p.statut === filtre),
    [paiements, filtre],
  )

  const boutiquesVisibles = useMemo(() => {
    const q = recherche.toLowerCase()
    return boutiques
      .map((b) => ({ ...b, etat: etatAbonnement(b, param) }))
      .filter((b) => b.nom.toLowerCase().includes(q) || b.shop_code.toLowerCase().includes(q))
      .filter((b) => {
        if (filtreBoutiques === 'tous') return true
        if (filtreBoutiques === 'a_relancer') return b.etat[2] >= 2
        return b.etat[2] === 1
      })
      .sort((a, b) => b.etat[2] - a.etat[2])
  }, [boutiques, param, recherche, filtreBoutiques])

  if (!paiements) return <Chargement />

  const nbAttente = paiements.filter((p) => p.statut === 'en_attente').length
  const encaisseMois = paiements
    .filter((p) => p.statut === 'confirme' && new Date(p.traite_le).getMonth() === new Date().getMonth()
      && new Date(p.traite_le).getFullYear() === new Date().getFullYear())
    .reduce((s, p) => s + Number(p.montant_usd), 0)

  const champ = (cle, label, props = {}) => (
    <label className="block text-sm">
      <span className="mb-1 block text-xs font-semibold text-slate-500">{label}</span>
      <input
        {...props}
        value={form?.[cle] ?? ''}
        onChange={(e) => setForm({ ...form, [cle]: e.target.value })}
        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 outline-none focus:border-navy"
      />
    </label>
  )

  return (
    <>
      <EnTete
        titre="Abonnements"
        sousTitre={`${nbAttente} paiement${nbAttente > 1 ? 's' : ''} à vérifier · ${usd(encaisseMois)} confirmés ce mois`}
      />
      <Erreur message={erreur} />

      <h2 className="mb-3 text-lg font-semibold text-navy">Paiements</h2>
      <div className="mb-4">
        <Filtres
          valeur={filtre}
          onChange={setFiltre}
          options={[['en_attente', 'À vérifier'], ['confirme', 'Confirmés'], ['refuse', 'Refusés'], ['tous', 'Tous']]}
        />
      </div>
      <Tableau
        lignes={paiementsVisibles}
        vide="Aucun paiement"
        colonnes={[
          { titre: 'Date', rendu: (p) => dateHeure(p.created_at) },
          {
            titre: 'Boutique',
            rendu: (p) => {
              const b = nomsBoutiques[p.shop_id]
              return b ? (
                <Link to={`/boutiques/${b.id}`} className="font-semibold text-navy hover:underline">{b.nom}</Link>
              ) : '—'
            },
          },
          {
            titre: 'Montant',
            rendu: (p) => (
              <div className="whitespace-nowrap">
                {usd(p.montant_usd)} · {p.mois} mois
                <div className="text-xs text-slate-400">{htg(p.montant_htg)} (1 $ = {Number(p.taux_htg)} HTG)</div>
              </div>
            ),
          },
          {
            titre: 'Mode / référence',
            rendu: (p) => (
              <div>
                {MODES[p.mode] ?? p.mode}
                <div className="font-mono text-xs text-slate-500">{p.reference}</div>
              </div>
            ),
          },
          {
            titre: 'Statut',
            rendu: (p) => {
              const [ton, libelle] = STATUTS_PAIEMENT[p.statut] ?? ['gris', p.statut]
              return (
                <div>
                  <Badge ton={ton}>{libelle}</Badge>
                  {p.statut === 'confirme' && p.periode_fin && (
                    <div className="mt-1 text-xs text-slate-400">jusqu'au {date(p.periode_fin)}</div>
                  )}
                  {p.note_admin && <div className="mt-1 text-xs text-slate-500">{p.note_admin}</div>}
                </div>
              )
            },
          },
          {
            titre: 'Actions',
            className: 'text-right whitespace-nowrap',
            rendu: (p) =>
              p.statut === 'en_attente' ? (
                <div className="flex justify-end gap-2">
                  <Bouton variante="vert" disabled={enCours === p.id} onClick={() => traiter(p, true)}>Confirmer</Bouton>
                  <Bouton variante="rouge" disabled={enCours === p.id} onClick={() => traiter(p, false)}>Refuser</Bouton>
                </div>
              ) : null,
          },
        ]}
      />

      <div className="mb-3 mt-10 flex flex-wrap items-end justify-between gap-3">
        <h2 className="text-lg font-semibold text-navy">Boutiques</h2>
        <Recherche valeur={recherche} onChange={setRecherche} placeholder="Nom ou code boutique…" />
      </div>
      <div className="mb-4">
        <Filtres
          valeur={filtreBoutiques}
          onChange={setFiltreBoutiques}
          options={[['tous', 'Toutes'], ['a_relancer', 'À relancer / expirées'], ['actives', 'Actives']]}
        />
      </div>
      <Tableau
        lignes={boutiquesVisibles}
        colonnes={[
          {
            titre: 'Boutique',
            rendu: (b) => (
              <div>
                <Link to={`/boutiques/${b.id}`} className="font-semibold text-navy hover:underline">{b.nom}</Link>
                <div className="text-xs text-slate-400">{b.shop_code}</div>
              </div>
            ),
          },
          { titre: 'Payé jusqu\'au', rendu: (b) => date(b.abonnement_fin) },
          { titre: 'Abonnement', rendu: (b) => <Badge ton={b.etat[0]}>{b.etat[1]}</Badge> },
          {
            titre: 'Actions',
            className: 'text-right whitespace-nowrap',
            rendu: (b) => (
              <Bouton variante="clair" disabled={enCours === b.id} onClick={() => prolonger(b)}>Prolonger</Bouton>
            ),
          },
        ]}
      />

      {form && (
        <>
          <h2 className="mb-3 mt-10 text-lg font-semibold text-navy">Paramètres</h2>
          <Carte className="p-5">
            <form onSubmit={enregistrerParametres} className="grid gap-4 sm:grid-cols-2">
              {champ('prix_usd', 'Prix par mois ($ US)', { type: 'number', min: 0, step: '0.01' })}
              {champ('taux_htg', 'Taux : 1 $ US = … HTG', { type: 'number', min: 1, step: '0.01' })}
              {champ('mois_gratuits', 'Mois gratuits pour une nouvelle boutique', { type: 'number', min: 0, max: 12 })}
              {champ('jours_grace', 'Jours de grâce après la fin', { type: 'number', min: 0, max: 60 })}
              {champ('moncash_numero', 'Numéro MonCash pour recevoir')}
              {champ('natcash_numero', 'Numéro NatCash pour recevoir')}
              <label className="block text-sm sm:col-span-2">
                <span className="mb-1 block text-xs font-semibold text-slate-500">Infos bancaires (banque, nom, numéro de compte)</span>
                <textarea
                  rows={2}
                  value={form.banque_infos ?? ''}
                  onChange={(e) => setForm({ ...form, banque_infos: e.target.value })}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 outline-none focus:border-navy"
                />
              </label>
              <label className="flex items-center gap-2 text-sm sm:col-span-2">
                <input
                  type="checkbox"
                  checked={!!form.masquage_auto}
                  onChange={(e) => setForm({ ...form, masquage_auto: e.target.checked })}
                />
                Cacher automatiquement aux clients les boutiques dont l'abonnement est expiré (après les jours de grâce)
              </label>
              <div className="flex items-center gap-3 sm:col-span-2">
                <Bouton type="submit" disabled={enCours === 'param'}>Enregistrer</Bouton>
                {Number(form.prix_usd) > 0 && Number(form.taux_htg) > 0 && (
                  <span className="text-sm text-slate-500">
                    {usd(form.prix_usd)} = {htg(Math.round(form.prix_usd * form.taux_htg))} par mois
                  </span>
                )}
                {message && <span className="text-sm text-vert">{message}</span>}
              </div>
            </form>
          </Carte>
        </>
      )}
    </>
  )
}
