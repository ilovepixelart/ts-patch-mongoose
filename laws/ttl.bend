import Base

# setPatchHistoryTTL (src/helpers.ts) over the history TTL index, observed on MongoDB: the index is
# NoIndex or Ttl{seconds}. An input is the empty string, unparseable (ms gives NaN), or a number of
# milliseconds: its sign, whole seconds and whether a fraction of a second remains. The number 0 is
# Millis{False, 0, False}.
# Invalid, empty and over-limit inputs report an error without changing the index.
# Negative and subsecond inputs disable expiry, even on repeat calls.
# Valid durations use whole seconds. Database command failures are outside the model.

type Input is Data:
  Empty{}
  Invalid{}
  TooLong{}
  Millis{neg: Bool, secs: Nat, frac: Bool}

type Index is Data:
  NoIndex{}
  Ttl{secs: Nat}

type Outcome is Data:
  R{index: Index, error: Bool}

def ttl(index: Index, input: Input) -> Outcome:
  match input:
    case Empty{}:
      R{index, True{}}
    case Invalid{}:
      R{index, True{}}
    case TooLong{}:
      R{index, True{}}
    case Millis{neg, secs, frac}:
      match neg secs:
        case True{} s:
          R{NoIndex{}, False{}}
        case False{} 0n:
          R{NoIndex{}, False{}}
        case False{} 1n+p:
          R{Ttl{1n+p}, False{}}

def index_of(r: Outcome) -> Index:
  match r:
    case R{index, error}:
      index
