<?php
/**
 * Test-site setup for DropWP's acceptance tests. Never install this on a real site.
 *
 * - Registers a `photo` post type with a `series` taxonomy.
 * - Forces Application Passwords on (the test site has no HTTPS).
 * - Creates an application password for user 1 and exposes it to the test harness.
 */

add_filter( 'wp_is_application_passwords_available', '__return_true' );

add_action( 'init', function () {
	register_post_type( 'photo', array(
		'label'        => 'Photos',
		'public'       => true,
		'show_in_rest' => true,
		'rest_base'    => 'photos',
		'has_archive'  => true,
		'supports'     => array( 'title', 'editor', 'thumbnail', 'excerpt' ),
	) );
	register_taxonomy( 'series', array( 'photo' ), array(
		'label'        => 'Series',
		'public'       => true,
		'show_in_rest' => true,
		'hierarchical' => true,
	) );
	// Used only by the two-way sync tests, which bring every post of a type into a folder.
	register_post_type( 'note', array(
		'label'        => 'Notes',
		'public'       => true,
		'show_in_rest' => true,
		'rest_base'    => 'notes',
		'supports'     => array( 'title', 'editor', 'thumbnail', 'excerpt' ),
		'taxonomies'   => array( 'post_tag' ),
	) );
	register_post_type( 'guide', array(
		'label'        => 'Guides',
		'public'       => true,
		'show_in_rest' => true,
		'rest_base'    => 'guides',
		'hierarchical' => true,
		'supports'     => array( 'title', 'editor', 'page-attributes' ),
	) );
	// A type DropWP must not offer: not exposed through the REST API.
	// Like a plugin's internal type: reachable by URL and over REST, but not public.
	register_post_type( 'internal', array( 'label' => 'Internal', 'public' => false, 'publicly_queryable' => true, 'show_ui' => true, 'show_in_rest' => true, 'rest_base' => 'internals' ) );
	register_post_type( 'secret', array( 'label' => 'Secret', 'public' => false, 'show_in_rest' => false ) );

	// A post type added by a must-use plugin has no activation hook, so make its permalinks work once.
	if ( '3' !== get_option( 'dropwp_test_rewrites' ) ) {
		flush_rewrite_rules( false );
		update_option( 'dropwp_test_rewrites', '3' );
	}
}, 99 );

add_action( 'rest_api_init', function () {
	register_rest_route( 'dropwp-test/v1', '/password', array(
		'methods'             => 'GET',
		'permission_callback' => '__return_true',
		'callback'            => function () {
			$password = get_option( 'dropwp_test_app_password' );
			if ( ! $password ) {
				$created  = WP_Application_Passwords::create_new_application_password( 1, array( 'name' => 'dropwp-test' ) );
				$password = $created[0];
				update_option( 'dropwp_test_app_password', $password );
			}
			$user = get_userdata( 1 );
			return array( 'user' => $user->user_login, 'password' => $password );
		},
	) );
} );
