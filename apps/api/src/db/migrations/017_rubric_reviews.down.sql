drop table if exists rubric_reviews;
alter table submissions drop column if exists rubric_review_count;
alter table submissions drop column if exists rubric_final_score;
