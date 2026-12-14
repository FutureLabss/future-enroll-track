-- Question-based assignments (2026-12-14).
--
-- An assignment can now carry a list of questions: single-choice, multiple-choice,
-- short answer and long answer. Assignments without questions keep the old single
-- text/image/link submission. Agreed with the training team:
--   * One attempt only. A quiz submission cannot be edited, deleted or resubmitted
--     by the student; it goes in once, through submit_assignment_quiz.
--   * Results are held until the tutor releases them (release_assignment_results).
--     Until then the student sees neither score nor answer key, and submissions
--     close once results are released so the key can't be passed to latecomers.
--   * Choice questions, and short answers with accepted answers, are marked on
--     submit; long answers (and short answers without accepted answers) wait for the
--     tutor (mark_quiz_answer). assignment_submissions.score is written only once a
--     submission is fully marked AND released, so every existing report, pass mark
--     and graduation check keeps reading the same column.
--
-- Students never read assignment_questions or assignment_answer_marks directly (no
-- student policy): the answer key would ship to the browser. get_assignment_quiz
-- hands them the questions, and the key and marks only after release.

ALTER TABLE public.assignments
  ADD COLUMN IF NOT EXISTS question_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS results_released_at timestamptz;

ALTER TABLE public.assignment_submissions
  ADD COLUMN IF NOT EXISTS answers jsonb;

CREATE TABLE public.assignment_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hub_id uuid NOT NULL REFERENCES public.hubs(id) ON DELETE CASCADE,
  assignment_id uuid NOT NULL REFERENCES public.assignments(id) ON DELETE CASCADE,
  position integer NOT NULL,
  question_type text NOT NULL
    CHECK (question_type IN ('single_choice', 'multiple_choice', 'short_answer', 'long_answer')),
  prompt text NOT NULL CHECK (length(btrim(prompt)) > 0),
  options jsonb NOT NULL DEFAULT '[]'::jsonb,
  correct_option_ids text[] NOT NULL DEFAULT '{}',
  accepted_answers text[] NOT NULL DEFAULT '{}',
  points integer NOT NULL DEFAULT 1 CHECK (points > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (assignment_id, position)
);

CREATE TABLE public.assignment_answer_marks (
  submission_id uuid NOT NULL REFERENCES public.assignment_submissions(id) ON DELETE CASCADE,
  question_id uuid NOT NULL REFERENCES public.assignment_questions(id) ON DELETE CASCADE,
  assignment_id uuid NOT NULL REFERENCES public.assignments(id) ON DELETE CASCADE,
  hub_id uuid NOT NULL REFERENCES public.hubs(id) ON DELETE CASCADE,
  points_awarded integer NOT NULL CHECK (points_awarded >= 0),
  auto_marked boolean NOT NULL DEFAULT false,
  marked_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  marked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (submission_id, question_id)
);
CREATE INDEX idx_assignment_answer_marks_assignment ON public.assignment_answer_marks (assignment_id);

DROP TRIGGER IF EXISTS trg_assignment_questions_set_hub_id ON public.assignment_questions;
CREATE TRIGGER trg_assignment_questions_set_hub_id BEFORE INSERT ON public.assignment_questions
  FOR EACH ROW EXECUTE FUNCTION public.set_hub_id_from_context();
DROP TRIGGER IF EXISTS trg_assignment_answer_marks_set_hub_id ON public.assignment_answer_marks;
CREATE TRIGGER trg_assignment_answer_marks_set_hub_id BEFORE INSERT ON public.assignment_answer_marks
  FOR EACH ROW EXECUTE FUNCTION public.set_hub_id_from_context();

ALTER TABLE public.assignment_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assignment_answer_marks ENABLE ROW LEVEL SECURITY;

-- Read-only for classroom staff and hub admins; every write goes through the RPCs below.
CREATE POLICY "Classroom staff read assignment questions" ON public.assignment_questions FOR SELECT
  USING (public.classroom_staff_access(public.assignment_classroom_id(assignment_id)));
CREATE POLICY "Classroom staff read answer marks" ON public.assignment_answer_marks FOR SELECT
  USING (public.classroom_staff_access(public.assignment_classroom_id(assignment_id)));

REVOKE ALL ON public.assignment_questions, public.assignment_answer_marks FROM anon, authenticated;
GRANT SELECT ON public.assignment_questions, public.assignment_answer_marks TO authenticated;
GRANT ALL ON public.assignment_questions, public.assignment_answer_marks TO service_role;

CREATE OR REPLACE FUNCTION public.assignment_is_quiz(_assignment_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.assignment_questions q WHERE q.assignment_id = _assignment_id);
$$;

-- "Students manage own submissions" is FOR ALL, so without this a student could
-- upsert a second attempt, delete theirs, or write their own score. Client writes
-- arrive as role authenticated; the SECURITY DEFINER RPCs run as the owner and pass.
-- Staff may still set grade/feedback (and an admin may delete a submission to allow
-- a retake), but answers, score and status come only from the marking RPCs.
CREATE OR REPLACE FUNCTION public.trg_guard_quiz_submissions()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  _assignment uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.assignment_id ELSE NEW.assignment_id END;
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') OR NOT public.assignment_is_quiz(_assignment) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF public.classroom_manage_access(public.assignment_classroom_id(_assignment)) THEN
    IF TG_OP = 'INSERT' THEN
      RAISE EXCEPTION 'Quiz answers can only be submitted by the student through the quiz form';
    ELSIF TG_OP = 'UPDATE' AND (NEW.answers IS DISTINCT FROM OLD.answers
                               OR NEW.score IS DISTINCT FROM OLD.score
                               OR NEW.status IS DISTINCT FROM OLD.status) THEN
      RAISE EXCEPTION 'Quiz scores come from the per-question marks; mark the answers instead';
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  RAISE EXCEPTION 'This assignment allows one attempt, submitted through the quiz form';
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_quiz_submissions ON public.assignment_submissions;
CREATE TRIGGER trg_guard_quiz_submissions
  BEFORE INSERT OR UPDATE OR DELETE ON public.assignment_submissions
  FOR EACH ROW EXECUTE FUNCTION public.trg_guard_quiz_submissions();

CREATE OR REPLACE FUNCTION public._normalize_quiz_answer(_t text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT lower(regexp_replace(btrim(coalesce(_t, '')), '\s+', ' ', 'g'));
$$;

-- Replaces the whole question list. Allowed only until the first submission, so a
-- submitted answer always refers to the question the student actually saw.
CREATE OR REPLACE FUNCTION public.save_assignment_questions(p_assignment_id uuid, p_questions jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _a        public.assignments%ROWTYPE;
  _hub      uuid;
  _q        jsonb;
  _i        integer := 0;
  _type     text;
  _opts     jsonb;
  _optids   text[];
  _correct  text[];
  _accepted text[];
  _points   integer;
  _total    integer := 0;
BEGIN
  SELECT * INTO _a FROM public.assignments WHERE id = p_assignment_id;
  IF _a.id IS NULL THEN
    RAISE EXCEPTION 'Assignment not found';
  END IF;
  IF NOT public.classroom_manage_access(_a.classroom_id) THEN
    RAISE EXCEPTION 'You do not have permission to edit this assignment''s questions';
  END IF;
  IF EXISTS (SELECT 1 FROM public.assignment_submissions WHERE assignment_id = p_assignment_id) THEN
    RAISE EXCEPTION 'Questions are locked once a student has submitted';
  END IF;
  IF p_questions IS NULL OR jsonb_typeof(p_questions) <> 'array' THEN
    RAISE EXCEPTION 'Questions must be a list';
  END IF;

  SELECT hub_id INTO _hub FROM public.classrooms WHERE id = _a.classroom_id;
  DELETE FROM public.assignment_questions WHERE assignment_id = p_assignment_id;

  FOR _q IN SELECT value FROM jsonb_array_elements(p_questions) LOOP
    _i := _i + 1;
    _type := _q->>'question_type';
    IF _type IS NULL OR _type NOT IN ('single_choice', 'multiple_choice', 'short_answer', 'long_answer') THEN
      RAISE EXCEPTION 'Question %: choose a question type', _i;
    END IF;
    IF coalesce(btrim(_q->>'prompt'), '') = '' THEN
      RAISE EXCEPTION 'Question %: the question text is empty', _i;
    END IF;
    _points := coalesce((_q->>'points')::integer, 1);
    IF _points < 1 THEN
      RAISE EXCEPTION 'Question %: points must be at least 1', _i;
    END IF;

    _opts := '[]'::jsonb;
    _correct := '{}';
    _accepted := '{}';

    IF _type IN ('single_choice', 'multiple_choice') THEN
      _opts := coalesce(_q->'options', '[]'::jsonb);
      IF jsonb_typeof(_opts) <> 'array' OR jsonb_array_length(_opts) < 2 THEN
        RAISE EXCEPTION 'Question %: add at least two options', _i;
      END IF;
      IF EXISTS (SELECT 1 FROM jsonb_array_elements(_opts) o
                 WHERE coalesce(o->>'id', '') = '' OR coalesce(btrim(o->>'text'), '') = '') THEN
        RAISE EXCEPTION 'Question %: every option needs text', _i;
      END IF;
      SELECT array_agg(o->>'id') INTO _optids FROM jsonb_array_elements(_opts) o;
      IF (SELECT count(DISTINCT x) FROM unnest(_optids) x) <> cardinality(_optids) THEN
        RAISE EXCEPTION 'Question %: option ids must be unique', _i;
      END IF;
      SELECT coalesce(array_agg(DISTINCT x), '{}') INTO _correct
        FROM jsonb_array_elements_text(coalesce(_q->'correct_option_ids', '[]'::jsonb)) x;
      IF NOT _correct <@ _optids THEN
        RAISE EXCEPTION 'Question %: the correct answer must be one of the options', _i;
      END IF;
      IF _type = 'single_choice' AND cardinality(_correct) <> 1 THEN
        RAISE EXCEPTION 'Question %: mark exactly one correct option', _i;
      END IF;
      IF _type = 'multiple_choice' AND cardinality(_correct) < 1 THEN
        RAISE EXCEPTION 'Question %: mark at least one correct option', _i;
      END IF;
      SELECT jsonb_agg(jsonb_build_object('id', o->>'id', 'text', btrim(o->>'text')) ORDER BY ord) INTO _opts
        FROM jsonb_array_elements(_opts) WITH ORDINALITY AS t(o, ord);
    ELSIF _type = 'short_answer' THEN
      SELECT coalesce(array_agg(DISTINCT btrim(x)) FILTER (WHERE btrim(x) <> ''), '{}') INTO _accepted
        FROM jsonb_array_elements_text(coalesce(_q->'accepted_answers', '[]'::jsonb)) x;
    END IF;

    INSERT INTO public.assignment_questions
      (hub_id, assignment_id, position, question_type, prompt, options, correct_option_ids, accepted_answers, points)
    VALUES (_hub, p_assignment_id, _i, _type, btrim(_q->>'prompt'), _opts, _correct, _accepted, _points);
    _total := _total + _points;
  END LOOP;

  UPDATE public.assignments
     SET question_count = _i,
         max_score = CASE WHEN _i > 0 THEN _total ELSE max_score END,
         updated_at = now()
   WHERE id = p_assignment_id;
  RETURN _i;
END;
$$;

-- Writes score/status once a submission is fully marked and its results are released.
CREATE OR REPLACE FUNCTION public._finalize_quiz_submission(p_submission_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _assignment uuid;
  _released   timestamptz;
  _questions  integer;
  _marked     integer;
  _total      integer;
BEGIN
  SELECT s.assignment_id, a.results_released_at INTO _assignment, _released
    FROM public.assignment_submissions s
    JOIN public.assignments a ON a.id = s.assignment_id
   WHERE s.id = p_submission_id;
  IF _assignment IS NULL OR _released IS NULL THEN
    RETURN;
  END IF;
  SELECT count(*) INTO _questions FROM public.assignment_questions WHERE assignment_id = _assignment;
  SELECT count(*), coalesce(sum(points_awarded), 0)::integer INTO _marked, _total
    FROM public.assignment_answer_marks WHERE submission_id = p_submission_id;
  IF _marked < _questions THEN
    RETURN;
  END IF;
  UPDATE public.assignment_submissions
     SET score = _total,
         status = 'graded',
         graded_at = coalesce(graded_at, now()),
         graded_by = coalesce(graded_by, auth.uid())
   WHERE id = p_submission_id
     AND (score IS DISTINCT FROM _total OR status <> 'graded');
END;
$$;

CREATE OR REPLACE FUNCTION public.submit_assignment_quiz(p_assignment_id uuid, p_answers jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _a       public.assignments%ROWTYPE;
  _q       public.assignment_questions%ROWTYPE;
  _hub     uuid;
  _ans     jsonb;
  _clean   jsonb := '{}'::jsonb;
  _sel     text[];
  _optids  text[];
  _text    text;
  _sub     uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  SELECT * INTO _a FROM public.assignments WHERE id = p_assignment_id;
  IF _a.id IS NULL
     OR _a.status <> 'published'
     OR NOT public.classroom_read_access(_a.classroom_id)
     OR (_a.cohort_id IS NOT NULL AND NOT public.cohort_is_mine(_a.cohort_id)) THEN
    RAISE EXCEPTION 'Assignment not found';
  END IF;
  IF NOT public.assignment_is_quiz(p_assignment_id) THEN
    RAISE EXCEPTION 'This assignment has no questions';
  END IF;
  IF _a.results_released_at IS NOT NULL THEN
    RAISE EXCEPTION 'Results for this assignment have been released, so it is closed for submissions';
  END IF;
  IF EXISTS (SELECT 1 FROM public.assignment_submissions
              WHERE assignment_id = p_assignment_id AND student_id = auth.uid()) THEN
    RAISE EXCEPTION 'You have already submitted this assignment';
  END IF;
  IF p_answers IS NULL OR jsonb_typeof(p_answers) <> 'object' THEN
    RAISE EXCEPTION 'Answers are missing';
  END IF;

  FOR _q IN SELECT * FROM public.assignment_questions WHERE assignment_id = p_assignment_id ORDER BY position LOOP
    _ans := p_answers -> _q.id::text;
    IF _q.question_type IN ('single_choice', 'multiple_choice') THEN
      IF _ans IS NULL OR jsonb_typeof(_ans->'option_ids') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Answer question % before submitting', _q.position;
      END IF;
      SELECT coalesce(array_agg(DISTINCT x), '{}') INTO _sel FROM jsonb_array_elements_text(_ans->'option_ids') x;
      SELECT array_agg(o->>'id') INTO _optids FROM jsonb_array_elements(_q.options) o;
      IF cardinality(_sel) = 0 THEN
        RAISE EXCEPTION 'Answer question % before submitting', _q.position;
      END IF;
      IF NOT _sel <@ _optids THEN
        RAISE EXCEPTION 'Question %: that answer is not one of the options', _q.position;
      END IF;
      IF _q.question_type = 'single_choice' AND cardinality(_sel) <> 1 THEN
        RAISE EXCEPTION 'Question %: pick one option', _q.position;
      END IF;
      _clean := _clean || jsonb_build_object(_q.id::text, jsonb_build_object('option_ids', to_jsonb(_sel)));
    ELSE
      _text := btrim(coalesce(_ans->>'text', ''));
      IF _text = '' THEN
        RAISE EXCEPTION 'Answer question % before submitting', _q.position;
      END IF;
      _clean := _clean || jsonb_build_object(_q.id::text, jsonb_build_object('text', _text));
    END IF;
  END LOOP;

  INSERT INTO public.assignment_submissions (assignment_id, student_id, answers, status, submitted_at)
  VALUES (p_assignment_id, auth.uid(), _clean,
          CASE WHEN _a.due_date IS NOT NULL AND _a.due_date < now() THEN 'late' ELSE 'submitted' END,
          now())
  RETURNING id INTO _sub;

  SELECT hub_id INTO _hub FROM public.classrooms WHERE id = _a.classroom_id;
  INSERT INTO public.assignment_answer_marks (submission_id, question_id, assignment_id, hub_id, points_awarded, auto_marked)
  SELECT _sub, q.id, q.assignment_id, _hub,
         CASE
           WHEN q.question_type IN ('single_choice', 'multiple_choice') THEN
             CASE WHEN (SELECT array_agg(x ORDER BY x) FROM jsonb_array_elements_text(_clean->(q.id::text)->'option_ids') x)
                     = (SELECT array_agg(x ORDER BY x) FROM unnest(q.correct_option_ids) x)
                  THEN q.points ELSE 0 END
           ELSE
             CASE WHEN EXISTS (SELECT 1 FROM unnest(q.accepted_answers) acc
                               WHERE public._normalize_quiz_answer(acc) = public._normalize_quiz_answer(_clean->(q.id::text)->>'text'))
                  THEN q.points ELSE 0 END
         END,
         true
    FROM public.assignment_questions q
   WHERE q.assignment_id = p_assignment_id
     AND (q.question_type IN ('single_choice', 'multiple_choice')
          OR (q.question_type = 'short_answer' AND cardinality(q.accepted_answers) > 0));

  RETURN _sub;
END;
$$;

-- Sets (or overrides) the marks for one answer, e.g. a long answer or a short answer
-- with a typo the accepted list missed.
CREATE OR REPLACE FUNCTION public.mark_quiz_answer(p_submission_id uuid, p_question_id uuid, p_points integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _assignment uuid;
  _q          public.assignment_questions%ROWTYPE;
BEGIN
  SELECT assignment_id INTO _assignment FROM public.assignment_submissions WHERE id = p_submission_id;
  IF _assignment IS NULL THEN
    RAISE EXCEPTION 'Submission not found';
  END IF;
  IF NOT public.classroom_manage_access(public.assignment_classroom_id(_assignment)) THEN
    RAISE EXCEPTION 'You do not have permission to mark this assignment';
  END IF;
  SELECT * INTO _q FROM public.assignment_questions WHERE id = p_question_id AND assignment_id = _assignment;
  IF _q.id IS NULL THEN
    RAISE EXCEPTION 'Question not found on this assignment';
  END IF;
  IF p_points IS NULL OR p_points < 0 OR p_points > _q.points THEN
    RAISE EXCEPTION 'Marks for question % must be between 0 and %', _q.position, _q.points;
  END IF;

  INSERT INTO public.assignment_answer_marks
    (submission_id, question_id, assignment_id, hub_id, points_awarded, auto_marked, marked_by, marked_at)
  VALUES (p_submission_id, p_question_id, _assignment, _q.hub_id, p_points, false, auth.uid(), now())
  ON CONFLICT (submission_id, question_id) DO UPDATE
    SET points_awarded = EXCLUDED.points_awarded,
        auto_marked = false,
        marked_by = EXCLUDED.marked_by,
        marked_at = EXCLUDED.marked_at;

  PERFORM public._finalize_quiz_submission(p_submission_id);
END;
$$;

-- Releases results: every fully marked submission gets its score and is marked
-- graded (which notifies the student); the rest follow as soon as they are marked.
CREATE OR REPLACE FUNCTION public.release_assignment_results(p_assignment_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _a       public.assignments%ROWTYPE;
  _s       record;
  _graded  integer;
  _waiting integer;
BEGIN
  SELECT * INTO _a FROM public.assignments WHERE id = p_assignment_id;
  IF _a.id IS NULL THEN
    RAISE EXCEPTION 'Assignment not found';
  END IF;
  IF NOT public.classroom_manage_access(_a.classroom_id) THEN
    RAISE EXCEPTION 'You do not have permission to release results for this assignment';
  END IF;
  IF NOT public.assignment_is_quiz(p_assignment_id) THEN
    RAISE EXCEPTION 'Only assignments with questions have results to release';
  END IF;

  UPDATE public.assignments SET results_released_at = coalesce(results_released_at, now()), updated_at = now()
   WHERE id = p_assignment_id;

  FOR _s IN SELECT id FROM public.assignment_submissions WHERE assignment_id = p_assignment_id LOOP
    PERFORM public._finalize_quiz_submission(_s.id);
  END LOOP;

  SELECT count(*) FILTER (WHERE status = 'graded'), count(*) FILTER (WHERE status <> 'graded')
    INTO _graded, _waiting
    FROM public.assignment_submissions WHERE assignment_id = p_assignment_id;

  INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, details)
  VALUES (auth.uid(), 'release_assignment_results', 'assignment', p_assignment_id,
          jsonb_build_object('graded', _graded, 'awaiting_marking', _waiting));

  RETURN jsonb_build_object('graded', _graded, 'awaiting_marking', _waiting);
END;
$$;

-- The student's view of a quiz: questions without the key, their own answers, and,
-- once results are released and they have submitted, the key and their marks.
CREATE OR REPLACE FUNCTION public.get_assignment_quiz(p_assignment_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _a        public.assignments%ROWTYPE;
  _sub      public.assignment_submissions%ROWTYPE;
  _staff    boolean;
  _released boolean;
  _show_key boolean;
BEGIN
  SELECT * INTO _a FROM public.assignments WHERE id = p_assignment_id;
  IF _a.id IS NULL THEN
    RAISE EXCEPTION 'Assignment not found';
  END IF;
  _staff := public.classroom_staff_access(_a.classroom_id);
  IF NOT _staff AND NOT (
       _a.status = 'published'
       AND public.classroom_read_access(_a.classroom_id)
       AND (_a.cohort_id IS NULL OR public.cohort_is_mine(_a.cohort_id))) THEN
    RAISE EXCEPTION 'Assignment not found';
  END IF;

  SELECT * INTO _sub FROM public.assignment_submissions
   WHERE assignment_id = p_assignment_id AND student_id = auth.uid();
  _released := _a.results_released_at IS NOT NULL;
  _show_key := _staff OR (_released AND _sub.id IS NOT NULL);

  RETURN jsonb_build_object(
    'released', _released,
    'questions', coalesce((
      SELECT jsonb_agg(
               jsonb_build_object('id', q.id, 'position', q.position, 'question_type', q.question_type,
                                  'prompt', q.prompt, 'options', q.options, 'points', q.points)
               || CASE WHEN _show_key
                       THEN jsonb_build_object('correct_option_ids', to_jsonb(q.correct_option_ids),
                                               'accepted_answers', to_jsonb(q.accepted_answers))
                       ELSE '{}'::jsonb END
               || CASE WHEN _released AND _sub.id IS NOT NULL
                       THEN jsonb_build_object('points_awarded', m.points_awarded)
                       ELSE '{}'::jsonb END
               ORDER BY q.position)
        FROM public.assignment_questions q
        LEFT JOIN public.assignment_answer_marks m ON m.question_id = q.id AND m.submission_id = _sub.id
       WHERE q.assignment_id = p_assignment_id), '[]'::jsonb),
    'submission', CASE WHEN _sub.id IS NULL THEN NULL ELSE jsonb_build_object(
      'id', _sub.id, 'answers', _sub.answers, 'status', _sub.status, 'submitted_at', _sub.submitted_at,
      'score', CASE WHEN _released THEN _sub.score END,
      'feedback', CASE WHEN _released THEN _sub.feedback END) END
  );
END;
$$;

REVOKE ALL ON FUNCTION public._finalize_quiz_submission(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.save_assignment_questions(uuid, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.submit_assignment_quiz(uuid, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.mark_quiz_answer(uuid, uuid, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.release_assignment_results(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_assignment_quiz(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_assignment_questions(uuid, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.submit_assignment_quiz(uuid, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.mark_quiz_answer(uuid, uuid, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.release_assignment_results(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_assignment_quiz(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.assignment_is_quiz(uuid) TO authenticated;
