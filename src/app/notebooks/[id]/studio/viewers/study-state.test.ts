import { describe, expect, test } from "bun:test";

import {
  cardsReducer,
  initialCards,
  initialQuiz,
  quizReducer,
  quizScore,
  shuffledOrder,
  type CardsAction,
  type CardsState,
  type QuizAction,
  type QuizState,
} from "./study-state";

const quiz = (state: QuizState, ...actions: QuizAction[]) =>
  actions.reduce(quizReducer, state);
const choose = (option: number): QuizAction => ({ type: "choose", option, options: 4 });

describe("the quiz", () => {
  test("answer, next, to the score; a retry starts over", () => {
    const correct = [2, 0, 3];
    let state = initialQuiz(3);
    expect(state).toMatchObject({ index: 0, done: false, chosen: [null, null, null] });
    // Next before an answer does nothing.
    expect(quiz(state, { type: "next" })).toBe(state);
    state = quiz(state, choose(2), { type: "next" }, choose(1), { type: "next" });
    expect(state).toMatchObject({ index: 2, chosen: [2, 1, null], done: false });
    state = quiz(state, choose(3), { type: "next" });
    expect(state.done).toBe(true);
    expect(quizScore(state, correct)).toBe(2);
    expect(quiz(state, { type: "retry" })).toEqual(initialQuiz(3));
  });

  test("an answer is final; out-of-range options are ignored", () => {
    const state = quiz(initialQuiz(2), choose(1));
    expect(quiz(state, choose(2))).toBe(state);
    const fresh = initialQuiz(2);
    expect(quiz(fresh, choose(4))).toBe(fresh);
    expect(quiz(fresh, choose(-1))).toBe(fresh);
    expect(quiz(fresh, choose(1.5))).toBe(fresh);
  });

  test("the hint toggles per question", () => {
    const state = quiz(initialQuiz(2), { type: "hint" });
    expect(state.hinted).toEqual([true, false]);
    expect(quiz(state, { type: "hint" }).hinted).toEqual([false, false]);
    expect(quiz(state, choose(0), { type: "next" }).hinted).toEqual([true, false]);
  });

  test("no questions: the score at once, nothing to do", () => {
    const state = initialQuiz(0);
    expect(state.done).toBe(true);
    expect(quiz(state, choose(0), { type: "next" }, { type: "hint" })).toBe(state);
  });
});

// A random source that keeps every item where it is (Fisher-Yates with 0.999…).
const keep = () => 0.999_999;

const cards = (state: CardsState, ...actions: CardsAction[]) =>
  actions.reduce(cardsReducer, state);

describe("the flashcards", () => {
  test("flip, next and previous within the set; moving shows the front", () => {
    let state = initialCards(3);
    state = cards(state, { type: "flip" });
    expect(state.flipped).toBe(true);
    state = cards(state, { type: "next" });
    expect(state).toEqual({ order: [0, 1, 2], position: 1, flipped: false });
    state = cards(state, { type: "next" }, { type: "next" }, { type: "flip" });
    expect(state).toMatchObject({ position: 2, flipped: true });
    // At the last card, next stays (flipped too).
    expect(cards(state, { type: "next" })).toBe(state);
    state = cards(
      state,
      { type: "previous" },
      { type: "previous" },
      { type: "previous" },
    );
    expect(state).toMatchObject({ position: 0, flipped: false });
  });

  test("shuffle: another order of the same cards, from the start; reset: in order", () => {
    const state = cards(initialCards(4), { type: "next" }, { type: "flip" });
    const order = shuffledOrder(state.order, () => 0);
    const shuffled = cards(state, { type: "shuffle", order });
    expect(shuffled).toEqual({ order, position: 0, flipped: false });
    expect(order.toSorted()).toEqual([0, 1, 2, 3]);
    expect(order).not.toEqual([0, 1, 2, 3]);
    expect(cards(shuffled, { type: "reset" })).toEqual(initialCards(4));
    // An order that isn't one of these cards is refused.
    expect(cards(state, { type: "shuffle", order: [0, 1, 1, 2] })).toBe(state);
    expect(cards(state, { type: "shuffle", order: [0, 1, 2] })).toBe(state);
  });

  test("shuffledOrder never returns the order it was given", () => {
    expect(shuffledOrder([0, 1, 2], keep)).not.toEqual([0, 1, 2]);
    expect(shuffledOrder([0], keep)).toEqual([0]);
    expect(shuffledOrder([], keep)).toEqual([]);
  });

  test("an empty set: nothing flips", () => {
    const state = initialCards(0);
    expect(cards(state, { type: "flip" }, { type: "next" })).toBe(state);
  });
});
