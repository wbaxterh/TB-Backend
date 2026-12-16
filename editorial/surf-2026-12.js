// Each group names one specific film and the evidence for that credit.
// The second source may establish identity rather than the film role.
const focus = 'https://tv.apple.com/au/movie/focus/umc.cmc.2e4cnf6xnopxkpyk5fbis4d4j';
const momentum = 'https://londonsurffilmfestival.com/momentum-generation';
const trilogy = 'https://www.redbull.com/us-en/films/trilogy';
const modern = 'https://www.redbull.com/int-en/films/modern-collective';
const cluster = 'https://www.surfertoday.com/surf-movies/cluster';
const rip =
  'https://stabmag.com/elsewhere/rip-4-a-mass-casualty-event-where-world-class-freesurfers-drink-the-boogaid/';

module.exports = [
  {
    film: 'focus-1994',
    evidence: focus,
    reference: momentum,
    riders: {
      'Kelly Slater':
        'Kelly Slater surfed in Taylor Steele’s Focus in 1994. Momentum Generation later revisited the friendships behind that group of surfers.',
      'Shane Dorian':
        'Shane Dorian was part of the crew Taylor Steele filmed for Focus. He returned to the story of that era in Momentum Generation.',
      'Rob Machado':
        'Rob Machado appears alongside Kelly Slater and Shane Dorian in Focus. The documentary Momentum Generation tells the story of their circle of friends.',
      'Taylor Knox':
        'Taylor Knox features in Focus, a 1994 surf film that cuts between wave riding and the crew’s time on land. He also appears in Momentum Generation.',
    },
  },
  {
    film: 'momentum-1992',
    evidence:
      'https://www.surfline.com/surf-news/watch-taylor-steeles-entire-surf-movie-collection/207217',
    reference: momentum,
    riders: {
      'Benji Weatherley':
        'Benji Weatherley surfed with Kalani Robb and Rob Machado in Taylor Steele’s Momentum. He is one of the surfers at the center of the later documentary Momentum Generation.',
      'Kalani Robb':
        'Kalani Robb appears in the 1992 surf film Momentum. Momentum Generation looks back at the group he surfed with, including Taylor Knox and Benji Weatherley.',
    },
  },
  {
    film: 'trilogy-2007',
    evidence: trilogy,
    reference: 'https://www.surfertoday.com/surf-movies/trilogy',
    riders: {
      'Taj Burrow':
        'Taj Burrow is one of three surfers profiled in Trilogy. Taylor Steele and Billabong paired his surfing with sections on Joel Parkinson and Andy Irons.',
      'Andy Irons':
        'Andy Irons features in Taylor Steele’s Trilogy, a film about the lives and surfing of Irons, Taj Burrow and Joel Parkinson.',
      'Joel Parkinson':
        'Joel Parkinson shares the screen with Andy Irons and Taj Burrow in Trilogy. The film follows the three surfers both in and out of the water.',
    },
  },
  {
    film: 'glad-you-scored-2022',
    evidence: 'https://chapter11.tv/blogs/news/glad-you-scored-015',
    reference: modern,
    riders: {
      'Dane Reynolds':
        'Dane Reynolds surfed in Modern Collective alongside Dion Agius and Jordy Smith. His later work with Chapter 11 TV includes the surf travel film Glad You Scored.',
    },
  },
  {
    film: 'mapping-the-reef-cloudbreak-2022',
    evidence: 'https://www.surfline.com/surf-news/mapping-the-reef-cloudbreak/162854',
    reference: 'https://www.ripcurl.com/blogs/the-search/the-kangs-a-new-search-film',
    role: 'GPS contributor',
    riders: {
      'Mick Fanning':
        'Mick Fanning contributed GPS data to the Cloudbreak reef mapping project. In The Kangs, he joins Gabriel Medina and Mason Ho on a surf trip along the Australian coast.',
    },
  },
  {
    film: 'white-rhino-2019',
    evidence: 'https://tubitv.com/movies/100048309/white-rhino',
    reference: 'https://www.volcom.com/blogs/true-to-this/the-dawn-of-the-stone-age-film',
    riders: {
      'Bruce Irons':
        'Bruce Irons appears with Nathan Fletcher and Mark Healey in the big-wave documentary White Rhino. Volcom also featured him in its animated surf film The Dawn of the Stone Age.',
    },
  },
  {
    film: 'plus-27-2024',
    evidence: 'https://www.youtube.com/watch?v=Zbf64foIjN4',
    reference: modern,
    riders: {
      'Jordy Smith':
        'Jordy Smith is part of the cast of Modern Collective. His own surf film Plus 27 features fellow surfers including Mikey February and Eli Beukes.',
    },
  },
  {
    film: 'roots-tr-productions-2020',
    evidence:
      'https://nobodysurf.com/alex-knost-surfing-costa-rica-and-california-from-roots-surf-movie-by-tr-productions/amp/',
    reference: 'https://www.vans.com/en-us/team/surf/alex-knost',
    riders: {
      'Alex Knost':
        'Alex Knost shapes boards as well as surfing them. His section in Tony Roberts’ Roots features waves in Costa Rica and California.',
    },
  },
  {
    film: 'on-the-process-2021',
    evidence: 'https://www.youtube.com/watch?v=PPRKcqB3J2g',
    reference:
      'https://www.worldsurfleague.com/posts/482173/some-real-talk-on-competition-with-jordy-smith-and-john-john-florence',
    riders: {
      'John John Florence':
        'John John Florence sits down with fellow surfer Jordy Smith in On The Process. The two trade stories about competing on tour.',
    },
  },
  {
    film: 'yeah-dude-2013',
    evidence: 'https://www.youtube.com/watch?v=NVhCHNjvRtk',
    reference: cluster,
    riders: {
      'Creed McTaggart':
        'Creed McTaggart and filmmaker Toby Cregan made Yeah Dude on a 2013 trip across the United States in an RV. McTaggart also surfed in Cluster.',
    },
  },
  {
    film: 'who-is-job-2010',
    evidence: 'https://www.youtube.com/watch?v=CUHbwip-yRs',
    reference: 'https://www.redbull.com/us-en/athlete/jamie-o-brien',
    riders: {
      "Jamie O'Brien":
        'Jamie O’Brien is the surfer behind the initials in Who Is J.O.B. The 2010 film followed his earlier surf project Freak Side.',
    },
  },
  {
    film: 'rip4-trad-relapse-2025',
    evidence: rip,
    reference: cluster,
    riders: {
      'Noa Deane':
        'Noa Deane features in Cluster and in DRAG Board Co’s RIP4: Trad Relapse. Craig Anderson joins him in both films.',
      'Craig Anderson':
        'Craig Anderson surfed alongside Dane Reynolds and Noa Deane in Cluster. He later appeared with Deane and Harry Bryant in RIP4: Trad Relapse.',
    },
  },
  {
    film: 'rip4-trad-relapse-2025',
    evidence: rip,
    reference: 'https://www.vans.com/en-us/team/surf/harry-bryant',
    riders: {
      'Harry Bryant':
        'Harry Bryant is a surfer from Sunshine Beach in Queensland, Australia. He appears alongside Craig Anderson and Noa Deane in RIP4: Trad Relapse.',
    },
  },
  {
    film: 'psychic-migrations-2015',
    evidence: 'https://www.volcom.com/blogs/true-to-this/psychic-migrations-film',
    reference: 'https://www.volcom.com/blogs/true-to-this/the-dawn-of-the-stone-age-film',
    riders: {
      'Ozzie Wright':
        'Ozzie Wright surfed in Ryan Thomas’ Psychic Migrations. He also appears in The Dawn of the Stone Age, an animated film based on Volcom surfers.',
    },
  },
  {
    film: 'ritualistic-tendencies-2026',
    evidence: 'https://www.youtube.com/watch?v=UeD_xVKh9Do',
    reference: modern,
    role: 'Co-creator and surfer',
    riders: {
      'Dion Agius':
        'Dion Agius surfed in Modern Collective with Dane Reynolds and Jordy Smith. He and Wade Carroll created Ritualistic Tendencies, Ritual Vision’s first full-length team film.',
    },
  },
  {
    film: 'caveheart-ii-2026',
    evidence: 'https://www.youtube.com/watch?v=5LbIZBlfjMg',
    reference: 'https://www.ripcurl.com/blogs/the-search/the-typhoon',
    riders: {
      'Mason Ho':
        'Mason Ho teamed up with Sheldon Paishon for Caveheart II. In The Typhoon, he and Tom Curren spent a week looking for surf in the North Pacific.',
    },
  },
  {
    film: 'free-scrubber-2021',
    evidence: 'https://www.youtube.com/watch?v=EguHmYWXpZ4',
    reference: 'https://www.ripcurl.com/blogs/the-search/the-typhoon',
    riders: {
      'Tom Curren':
        'Tom Curren is the featured surfer in Rip Curl’s Free Scrubber. The Typhoon follows Curren and Mason Ho on a North Pacific surf trip.',
    },
  },
  {
    film: 'island-x-2022',
    evidence: 'https://www.surfersjournal.com/editorial/return-to-the-bering/',
    reference: 'https://joshmulcoy.com/',
    riders: {
      'Josh Mulcoy':
        'Josh Mulcoy leads surf trips in Alaska and Mexico. In Ben Weiland’s Island X, he travels to an island in the Bering Sea with Pete Devries and Noah Wegrich.',
    },
  },
];
