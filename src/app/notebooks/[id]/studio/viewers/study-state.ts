// The quiz's and the flashcards' state as reducers (task 5.3): what a click or a key does,
// apart from the markup, so it is tested without a browser.

export type QuizState = {
  count: number;
  // The question shown.
  index: number;
  // The option chosen per question; null until answered. An answer is final.
  chosen: (number | null)[];
  // Whether the question's hint is shown.
  hinted: boolean[];
  // Past the last question: the score shows.
  done: boolean;
};

export type QuizAction =
  | { type: "choose"; option: number; options: number }
  | { type: "hint" }
  | { type: "next" }
  | { type: "retry" };

export function initialQuiz(count: number): QuizState {
  return {
    count,
    index: 0,
    chosen: Array.from({ length: count }, () => null),
    hinted: Array.from({ length: count }, () => false),
    done: count === 0,
  };
}

export function quizReducer(state: QuizState, action: QuizAction): QuizState {
  const { index } = state;
  switch (action.type) {
    case "choose": {
      if (state.done || state.chosen[index] !== null) return state;
      if (!Number.isInteger(action.option)) return state;
      if (action.option < 0 || action.option >= action.options) return state;
      return { ...state, chosen: state.chosen.with(index, action.option) };
    }
    case "hint":
      if (state.done) return state;
      return { ...state, hinted: state.hinted.with(index, !state.hinted[index]) };
    case "next":
      if (state.done || state.chosen[index] === null) return state;
      return index + 1 >= state.count
        ? { ...state, done: true }
        : { ...state, index: index + 1 };
    case "retry":
      return initialQuiz(state.count);
  }
}

/** How many of the answers chose the correct option. */
export function quizScore(state: QuizState, correct: readonly number[]): number {
  return state.chosen.filter(
    (option, index) => option !== null && option === correct[index],
  ).length;
}

export type CardsState = {
  // The cards' indices in the order shown (shuffled or not).
  order: number[];
  // Where in `order` the card shown is.
  position: number;
  flipped: boolean;
};

export type CardsAction =
  | { type: "flip" }
  | { type: "next" }
  | { type: "previous" }
  // The new order, made where randomness may be (an event handler): shuffledOrder.
  | { type: "shuffle"; order: readonly number[] }
  | { type: "reset" };

export function initialCards(count: number): CardsState {
  return {
    order: Array.from({ length: count }, (_, index) => index),
    position: 0,
    flipped: false,
  };
}

/** A new order (Fisher-Yates), not the one before where another exists. */
export function shuffledOrder(order: readonly number[], random: () => number): number[] {
  const next = [...order];
  for (let index = next.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [next[index], next[other]] = [next[other]!, next[index]!];
  }
  // A shuffle that changes nothing looks broken: a rotation instead.
  if (next.length > 1 && next.every((value, index) => value === order[index])) {
    next.push(next.shift()!);
  }
  return next;
}

export function cardsReducer(state: CardsState, action: CardsAction): CardsState {
  const last = state.order.length - 1;
  switch (action.type) {
    case "flip":
      return state.order.length === 0 ? state : { ...state, flipped: !state.flipped };
    case "next":
      return state.position >= last
        ? state
        : { ...state, position: state.position + 1, flipped: false };
    case "previous":
      return state.position <= 0
        ? state
        : { ...state, position: state.position - 1, flipped: false };
    case "shuffle": {
      // Only a reordering of the same cards.
      const same =
        action.order.length === state.order.length &&
        action.order.toSorted((a, b) => a - b).every((value, index) => value === index);
      return same ? { order: [...action.order], position: 0, flipped: false } : state;
    }
    case "reset":
      return initialCards(state.order.length);
  }
}
