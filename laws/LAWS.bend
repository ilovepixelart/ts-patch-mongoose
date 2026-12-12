# The laws: the proven contract of ts-patch-mongoose. A human states them; PROOF.bend must prove them,
# and `npm run laws` fails while one is open. The models they quote mirror src/; SPEC.bend holds the
# predicates they use. Claims not yet proven are in CLAIMS.bend.

import Base
import ./patch.bend as P
import ./chunk.bend as C
import ./entry.bend as E
import ./ttl.bend as Tt
import ./omit.bend as O
import ./history.bend as Hs
import ./SPEC.bend as Spec

# LAW (the contract): applying the diff of a and b to a gives a document that agrees with b on every key.
law apply_diff_roundtrip:
  for +a: +List<P.Entry>
  for +b: +List<P.Entry>
  for db: Spec.Distinct(b)
  for +j: Nat
  {P.lookup(P.apply(P.diff(a, b), a), j) == P.lookup(b, j) : Maybe<Nat>}

# LAW: the round trip needs distinct keys: with key 1 twice in the target, it reads the last value, not the first.
law roundtrip_needs_distinct:
  {P.lookup(P.apply(P.diff({[] : +List<P.Entry>}, {[P.E{1n, 0n}, P.E{1n, 1n}] : +List<P.Entry>}), {[] : +List<P.Entry>}), 1n) != P.lookup({[P.E{1n, 0n}, P.E{1n, 1n}] : +List<P.Entry>}, 1n) : Maybe<Nat>}

# LAW: a document diffed against itself gives no operations.
law diff_self_empty:
  for +a: +List<P.Entry>
  for da: Spec.Distinct(a)
  {P.diff(a, a) == {[] : List<P.Op>} : List<P.Op>}

# ---- chunk ----

# LAW: the chunks of a list, concatenated, are the list: no element lost, repeated or moved.
law chunk_concat:
  for +xs: +List<Nat>
  for +size: Nat
  {List.concat(&2, Nat, C.chunk(xs, size)) == xs : +List<Nat>}

# LAW: with a size of one or more, every chunk is non-empty and holds at most size elements.
law chunk_pieces_fit:
  for +xs: +List<Nat>
  for +s: Nat
  {Spec.pieces_fit(C.chunk(xs, 1n+s), 1n+s) == True{} : Bool}

# ---- omitDeep ----

# LAW: a dotted omit path whose head is unsafe (constructor, prototype) changes nothing, at any depth.
law omit_unsafe_path_ignored:
  for fuel: Nat
  for n: O.Node
  for +u: Nat
  for +un: {O.unsafe(u) == True{} : Bool}
  for +x: Nat
  for +xs: +List<Nat>
  for +keys: +List<+List<Nat>>
  {O.go(fuel, n, O.with_path(u, x, xs, keys)) == O.go(fuel, n, keys) : O.Node}

# LAW: a key the key list omits at the top level ([k]) is not among the fields of the result, given
# the walk enough fuel for the fields.
law omit_drops_top_key:
  for +fs: +List<O.Field>
  for +f: Nat
  for +keys: +List<+List<Nat>>
  for +k: Nat
  for t: {O.is_top(keys, k) == True{} : Bool}
  {Spec.has_field(O.unwrap_fs(O.go(Nat.add(List.length(&2, O.Field, fs), 1n+f), O.Fs{fs}, keys)), k) == False{} : Bool}

# ---- history contract ----

# LAW: a call with ignoreHook (an update, delete, bulk update or delete, or upsert) writes no history,
# whatever is omitted.
law ignore_hook_silent:
  for +c: Hs.Cfg
  for +o: Hs.Omit
  for st: Hs.State
  for k: Hs.Call
  for q: Spec.Sets(Spec.Hook{}, k)
  {Hs.hist_of(Hs.call(c, o, st, k)) == Hs.hist_of(st) : +List<Hs.Hist>}

# LAW: a call with ignoreHook emits no event, whatever is omitted.
law ignore_hook_quiet:
  for +c: Hs.Cfg
  for +o: Hs.Omit
  for st: Hs.State
  for k: Hs.Call
  for q: Spec.Sets(Spec.Hook{}, k)
  {Hs.evs_of(Hs.call(c, o, st, k)) == Hs.evs_of(st) : +List<Hs.Ev>}

# LAW: a call with ignorePatchHistory writes no history, whatever its other switches.
law ignore_history_silent:
  for +c: Hs.Cfg
  for +o: Hs.Omit
  for st: Hs.State
  for k: Hs.Call
  for q: Spec.Sets(Spec.History{}, k)
  {Hs.hist_of(Hs.call(c, o, st, k)) == Hs.hist_of(st) : +List<Hs.Hist>}

# LAW: a call with ignoreEvent emits no event, whatever its other switches.
law ignore_event_quiet:
  for +c: Hs.Cfg
  for +o: Hs.Omit
  for st: Hs.State
  for k: Hs.Call
  for q: Spec.Sets(Spec.Event{}, k)
  {Hs.evs_of(Hs.call(c, o, st, k)) == Hs.evs_of(st) : +List<Hs.Ev>}

# LAW: an update of a missing document changes nothing.
law update_missing_noop:
  for +c: Hs.Cfg
  for +store: +List<Hs.Rec>
  for +hist: +List<Hs.Hist>
  for +evs: +List<Hs.Ev>
  for +id: Nat
  for +doc: +List<P.Entry>
  for +f: Hs.Flags
  for e: {Hs.find(store, id) == {None{} : Maybe<+List<P.Entry>>} : Maybe<+List<P.Entry>>}
  {Hs.step(c, Hs.S{store, hist, evs}, Hs.Update{id, doc, f}) == Hs.S{store, hist, evs} : Hs.State}

# LAW: a delete of a missing document changes nothing.
law delete_missing_noop:
  for +c: Hs.Cfg
  for +store: +List<Hs.Rec>
  for +hist: +List<Hs.Hist>
  for +evs: +List<Hs.Ev>
  for +id: Nat
  for +f: Hs.Flags
  for e: {Hs.find(store, id) == {None{} : Maybe<+List<P.Entry>>} : Maybe<+List<P.Entry>>}
  {Hs.step(c, Hs.S{store, hist, evs}, Hs.Delete{id, f}) == Hs.S{store, hist, evs} : Hs.State}

# LAW: creating an id that exists changes nothing.
law create_existing_noop:
  for +c: Hs.Cfg
  for +store: +List<Hs.Rec>
  for +hist: +List<Hs.Hist>
  for +evs: +List<Hs.Ev>
  for +id: Nat
  for +doc: +List<P.Entry>
  for +old: +List<P.Entry>
  for e: {Hs.find(store, id) == {Some{old} : Maybe<+List<P.Entry>>} : Maybe<+List<P.Entry>>}
  {Hs.step(c, Hs.S{store, hist, evs}, Hs.Create{id, doc}) == Hs.S{store, hist, evs} : Hs.State}

# LAW: with patch history disabled, no call writes history, bulk calls and upserts included.
law disabled_writes_no_history:
  for ks: List<Hs.Call>
  for +ev: Bool
  for +o: Hs.Omit
  for st: Hs.State
  {Hs.hist_of(Hs.calls(ks, Hs.Cfg{False{}, ev}, o, st)) == Hs.hist_of(st) : +List<Hs.Hist>}

# LAW: with no events configured, no call emits one, bulk calls and upserts included.
law unconfigured_emits_nothing:
  for ks: List<Hs.Call>
  for +h: Bool
  for +o: Hs.Omit
  for st: Hs.State
  {Hs.evs_of(Hs.calls(ks, Hs.Cfg{h, False{}}, o, st)) == Hs.evs_of(st) : +List<Hs.Ev>}

# LAW: whatever the calls, each update entry's version is above every version recorded before it for
# the same document, across deletes and new creates of its id.
law versions_rise:
  for ks: List<Hs.Call>
  for +c: Hs.Cfg
  for +o: Hs.Omit
  {Spec.versions_rise(Hs.hist_of(Hs.calls(ks, c, o, Hs.empty()))) == True{} : Bool}

# LAW: the stored documents depend on the commands only: never on the configuration, the switches,
# the history or the events.
law store_independent:
  for cmds: List<Hs.Cmd>
  for +c: Hs.Cfg
  for st: Hs.State
  {Hs.store_of(Hs.run(cmds, c, st)) == Spec.store_run(cmds, Hs.store_of(st)) : +List<Hs.Rec>}

# LAW: a key the omit option lists never reaches history: no command records it in an entry's
# document or patch.
law omitted_never_recorded:
  for +c: Hs.Cfg
  for +keys: +List<Nat>
  for +i: Bool
  for +store: +List<Hs.Rec>
  for +hist: +List<Hs.Hist>
  for +evs: +List<Hs.Ev>
  for cmd: Hs.Cmd
  for +k: Nat
  for +m: {Hs.mem(keys, k) == True{} : Bool}
  for q: {Spec.hist_mentions(hist, k) == False{} : Bool}
  {Spec.hist_mentions(Hs.hist_of(Hs.step_with(c, Hs.Omit{keys, i}, Hs.S{store, hist, evs}, cmd)), k) == False{} : Bool}

# LAW: an update that changes only omitted keys records no history entry and emits no event.
law omit_only_change_silent:
  for +c: Hs.Cfg
  for +keys: +List<Nat>
  for +i: Bool
  for +store: +List<Hs.Rec>
  for +hist: +List<Hs.Hist>
  for +evs: +List<Hs.Ev>
  for +id: Nat
  for +doc: +List<P.Entry>
  for +old: +List<P.Entry>
  for +f: Hs.Flags
  for e: {Hs.find(store, id) == {Some{old} : Maybe<+List<P.Entry>>} : Maybe<+List<P.Entry>>}
  for d: Spec.Distinct(Hs.strip(keys, old))
  for s: {Hs.strip(keys, old) == Hs.strip(keys, doc) : +List<P.Entry>}
  {Spec.records(Hs.step_with(c, Hs.Omit{keys, i}, Hs.S{store, hist, evs}, Hs.Update{id, doc, f})) == Hs.S{[], hist, evs} : Hs.State}

# LAW (the plugin's contract): after any commands whose documents have distinct keys, replaying a
# document's history gives the stored document, key by key; for a deleted or missing document both say
# there is none. History is on and no switch is set.
law replay_matches_store:
  for cmds: List<Hs.Cmd>
  for dc: Spec.AllDistinct(cmds)
  for nf: Spec.NoSwitches(cmds)
  for +ev: Bool
  for +id: Nat
  for +j: Nat
  st = Hs.run(cmds, Hs.Cfg{True{}, ev}, Hs.empty())
  {Spec.doc_lookup(Spec.replay(Hs.hist_of(st), id), j) == Spec.doc_lookup(Hs.find(Hs.store_of(st), id), j) : Maybe<Maybe<Nat>>}

# LAW: with fields omitted (and _id kept), replaying a document's history gives the stored document
# without its omitted fields, key by key. History is on and no switch is set.
law replay_matches_omitted_store:
  for cmds: List<Hs.Cmd>
  for dc: Spec.AllDistinct(cmds)
  for nf: Spec.NoSwitches(cmds)
  for +ev: Bool
  for +keys: +List<Nat>
  for +id: Nat
  for +j: Nat
  st = Hs.run_with(cmds, Hs.Cfg{True{}, ev}, Hs.Omit{keys, False{}}, Hs.empty())
  {Spec.doc_lookup(Spec.replay(Hs.hist_of(st), id), j) == Spec.doc_lookup(Spec.doc_strip(keys, Hs.find(Hs.store_of(st), id)), j) : Maybe<Maybe<Nat>>}

# ---- bulk operations and upserts ----

# LAW: an upsert of an existing document is an update of it.
law upsert_existing_is_update:
  for +c: Hs.Cfg
  for +o: Hs.Omit
  for +store: +List<Hs.Rec>
  for +hist: +List<Hs.Hist>
  for +evs: +List<Hs.Ev>
  for +id: Nat
  for +doc: +List<P.Entry>
  for +old: +List<P.Entry>
  for +f: Hs.Flags
  for e: {Hs.find(store, id) == {Some{old} : Maybe<+List<P.Entry>>} : Maybe<+List<P.Entry>>}
  {Hs.call(c, o, Hs.S{store, hist, evs}, Hs.Upsert{id, doc, f}) == Hs.step_with(c, o, Hs.S{store, hist, evs}, Hs.Update{id, doc, f}) : Hs.State}

# LAW: an upsert of a missing document, with no switch set, is a create of it.
law upsert_missing_is_create:
  for +c: Hs.Cfg
  for +o: Hs.Omit
  for +store: +List<Hs.Rec>
  for +hist: +List<Hs.Hist>
  for +evs: +List<Hs.Ev>
  for +id: Nat
  for +doc: +List<P.Entry>
  for e: {Hs.find(store, id) == {None{} : Maybe<+List<P.Entry>>} : Maybe<+List<P.Entry>>}
  {Hs.call(c, o, Hs.S{store, hist, evs}, Hs.Upsert{id, doc, Hs.Flags{False{}, False{}, False{}}}) == Hs.step_with(c, o, Hs.S{store, hist, evs}, Hs.Create{id, doc}) : Hs.State}

# LAW: unlike a create, an upsert of a missing document honours ignorePatchHistory: it writes no history.
law upsert_missing_honours_ignore_history:
  for +c: Hs.Cfg
  for +o: Hs.Omit
  for +store: +List<Hs.Rec>
  for +hist: +List<Hs.Hist>
  for +evs: +List<Hs.Ev>
  for +id: Nat
  for +doc: +List<P.Entry>
  for +ev: Bool
  for e: {Hs.find(store, id) == {None{} : Maybe<+List<P.Entry>>} : Maybe<+List<P.Entry>>}
  {Hs.hist_of(Hs.call(c, o, Hs.S{store, hist, evs}, Hs.Upsert{id, doc, Hs.Flags{False{}, ev, True{}}})) == hist : +List<Hs.Hist>}

# LAW: a delete whose preDelete rejects changes nothing (store, history, events) unless the hook is skipped.
law vetoed_delete_changes_nothing:
  for +c: Hs.Cfg
  for +o: Hs.Omit
  for st: Hs.State
  for +ids: +List<Nat>
  for +f: Hs.Flags
  for n: {Hs.skipped(f) == False{} : Bool}
  {Hs.call(c, o, st, Hs.DeleteVetoed{ids, f}) == st : Hs.State}

# ---- entry metadata ----

# LAW: a getter that throws or rejects stores nothing, as one that returns undefined does.
law failed_getter_is_undefined:
  {E.field(E.Failed{}) == E.field(E.Undefined{}) : Maybe<E.Field>}

# LAW: a getter that returns null stores null: only undefined, a throw or a rejection store nothing.
law null_getter_is_stored:
  {E.field(E.Null{}) != {None{} : Maybe<E.Field>} : Maybe<E.Field>}

# LAW: a name option, when set, is the entry's name, whatever the model is called.
law name_option_wins:
  for +n: Nat
  for +m: Nat
  {E.name(Some{n}, m) == n : Nat}

# ---- history TTL ----

# LAW: a TTL of one second or more in whole seconds leaves exactly that index, without an error, whatever was there.
# Millis holds at most MongoDB's limit of seconds; a longer TTL is TooLong.
law ttl_whole_seconds_set:
  for i: Tt.Index
  for +p: Nat
  {Tt.ttl(i, Tt.Millis{False{}, 1n+p, False{}}) == Tt.R{Tt.Ttl{1n+p}, False{}} : Tt.Outcome}

# LAW: setting the same whole-second TTL again changes nothing.
law ttl_whole_seconds_idempotent:
  for i: Tt.Index
  for +p: Nat
  {Tt.ttl(Tt.index_of(Tt.ttl(i, Tt.Millis{False{}, 1n+p, False{}})), Tt.Millis{False{}, 1n+p, False{}}) == Tt.ttl(i, Tt.Millis{False{}, 1n+p, False{}}) : Tt.Outcome}

# LAW: a TTL below one second, of either sign, drops an existing index without an error.
law ttl_below_second_drops:
  for +e: Nat
  for neg: Bool
  for frac: Bool
  {Tt.ttl(Tt.Ttl{e}, Tt.Millis{neg, 0n, frac}) == Tt.R{Tt.NoIndex{}, False{}} : Tt.Outcome}

# LAW: a negative TTL of any length drops an existing index without an error.
law ttl_negative_drops:
  for +e: Nat
  for +secs: Nat
  for frac: Bool
  {Tt.ttl(Tt.Ttl{e}, Tt.Millis{True{}, secs, frac}) == Tt.R{Tt.NoIndex{}, False{}} : Tt.Outcome}

# Disabling expiry twice cannot accidentally enable immediate expiry.
law ttl_disabled_stays_disabled:
  for neg: Bool
  for frac: Bool
  {Tt.ttl(Tt.NoIndex{}, Tt.Millis{neg, 0n, frac}) == Tt.R{Tt.NoIndex{}, False{}} : Tt.Outcome}

law ttl_preserves_empty:
  for +i: Tt.Index
  {Tt.ttl(i, Tt.Empty{}) == Tt.R{i, True{}} : Tt.Outcome}

law ttl_preserves_invalid:
  for +i: Tt.Index
  {Tt.ttl(i, Tt.Invalid{}) == Tt.R{i, True{}} : Tt.Outcome}

law ttl_preserves_toolong:
  for +i: Tt.Index
  {Tt.ttl(i, Tt.TooLong{}) == Tt.R{i, True{}} : Tt.Outcome}
